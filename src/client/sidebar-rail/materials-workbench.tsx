/**
 * 3.0 右侧栏「项目资料」工作台 — reads the shared library-core snapshot.
 * Clean hairline list, pending group header, eye/manage/more toolbar with prompt-guide menu.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { Feedback, FeedbackLayer } from "../components/Feedback.tsx";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons.tsx";
import type { LibraryItem, LibraryKind, LibraryMutation } from "../../domain/library.ts";
import { getLibraryStore } from "../library-core/store.ts";
import { useLibraryCoreState } from "../library-core/react.ts";
import { categories, isSessionNote, matchesLibraryItem, stateCounts, stateLabels } from "../library-core/view.ts";
import { getActiveHostDraftWriter } from "../forward/hostDraftWriter.ts";
import type { PaneProps, SidebarRailState } from "./state.ts";
import { isRailUiStorageFromCurrentPage, patchRailUiProject, readRailUiLastView, readRailUiProject, type RailUiMaterialsStatus } from "./ui-memory.ts";
import { LibraryManagerModal } from "../library-core/LibraryManagerModal.tsx";
import { buildMaterialsGuidePrompt } from "./materialsGuide.ts";

export interface MaterialsPaneProps extends PaneProps {
  /** True while the rail shows another session than the main window's current chat (viewing-other banner). */
  viewingOther?: boolean;
}

type StatusFilter = "all" | "pending" | "active" | "archived" | "ignored";
/** IN-2026-12-31-020：资料状态默认「在用」，类别默认「全部」；重置回到这两个默认值。 */
export const DEFAULT_MATERIALS_STATUS_FILTER: StatusFilter = "active";
export const shelfMarks = { credential:"key",machine:"probe",workspace:"cabinet",dependency:"engine",document:"knowledge",artifact:"flag",service:"link",note:"quill" } as const;
const KINDS: LibraryKind[] = ["credential", "machine", "workspace", "dependency", "document", "artifact", "service", "note"];

const HIDE_CONTENT_STORAGE_KEY = "superfish.rail.materials.hideContent";

function readHidden(): boolean {
  try {
    return localStorage.getItem(HIDE_CONTENT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeHidden(hidden: boolean): void {
  try {
    localStorage.setItem(HIDE_CONTENT_STORAGE_KEY, hidden ? "1" : "0");
  } catch {
    // 存储不可用时仅影响持久化，本次切换仍在当前页面生效。
  }
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
      {off && <path d="M2 2l20 20" />}
    </svg>
  );
}

function KindLineIcon({ kind }: { kind: LibraryKind }): ReactNode {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
  };
  switch (kind) {
    case "credential":
      return <svg {...common}><circle cx="8" cy="14" r="4" /><path d="M11 11l8-8M16 6l3 3M14 8l2 2" /></svg>;
    case "machine":
      return <svg {...common}><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8M12 17v4" /></svg>;
    case "workspace":
      return <svg {...common}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></svg>;
    case "dependency":
      return <svg {...common}><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M4 7.5l8 4.5 8-4.5M12 12v9" /></svg>;
    case "artifact":
      return <svg {...common}><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="M21 15l-5-5L5 21" /></svg>;
    case "service":
      return <svg {...common}><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>;
    case "note":
      return <svg {...common}><path d="M20 4c-6 0-12 5-13 12l-3 4 4-3c7-1 12-7 12-13z" /><path d="M4 20L16 8" /></svg>;
    case "document":
    default:
      return <svg {...common}><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" /><path d="M14 3v6h6M8 13h8M8 17h5" /></svg>;
  }
}

function GroupHeader({ label, count, accentDot }: { label: string; count: number; accentDot?: boolean }) {
  return (
    <div className="sfr-group-head">
      <div className="sfr-group-head-left">
        {accentDot ? <span className="sfr-group-dot" aria-hidden="true" /> : null}
        <span>{label}</span>
      </div>
      <span className="sfr-group-n">{count}</span>
    </div>
  );
}

interface ProjectMaterialsFilter {
  status: StatusFilter;
  kind: LibraryKind | "all";
}

/** Live per-store per-project filter cache: survives tab switches and sidebar close/reopen on the same rail store. */
const liveProjectFilters = new WeakMap<object, Map<string, ProjectMaterialsFilter>>();

function toKindFilter(raw: string | undefined): LibraryKind | "all" {
  return raw && (raw === "all" || (KINDS as readonly string[]).includes(raw)) ? (raw as LibraryKind | "all") : "all";
}

function rememberLiveProjectFilter(store: object, projectId: string | null, filter: ProjectMaterialsFilter): void {
  if (!projectId) return;
  let map = liveProjectFilters.get(store);
  if (!map) { map = new Map(); liveProjectFilters.set(store, map); }
  map.set(projectId, filter);
}

function readInitialProjectFilter(store: object, projectId: string | null): ProjectMaterialsFilter {
  if (!projectId) {
    const last = readRailUiLastView();
    return {
      status: last.materialsStatus ?? DEFAULT_MATERIALS_STATUS_FILTER,
      kind: toKindFilter(last.materialsKind),
    };
  }
  const live = liveProjectFilters.get(store)?.get(projectId);
  if (live) return live;
  // Fresh page load / refresh hydrates from persisted project memory; a brand-new store in the same
  // live page starts from project defaults (materials filters belong to their project and live store).
  const saved = isRailUiStorageFromCurrentPage() ? undefined : readRailUiProject(projectId)?.materials;
  const initial: ProjectMaterialsFilter = {
    status: saved?.status ?? DEFAULT_MATERIALS_STATUS_FILTER,
    kind: toKindFilter(saved?.kind),
  };
  rememberLiveProjectFilter(store, projectId, initial);
  return initial;
}

export function MaterialsPane({ store, state, viewingOther }: MaterialsPaneProps) {
  const projectId = state.context?.projectId ?? null;
  const libState = useLibraryCoreState(projectId);
  const [statusFilter, setStatusFilterState] = useState<StatusFilter>(() => readInitialProjectFilter(store, projectId).status);
  const [kind, setKindState] = useState<LibraryKind | "all">(() => readInitialProjectFilter(store, projectId).kind);
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [hideContent, setHideContent] = useState<boolean>(() => readHidden());
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerNew, setManagerNew] = useState(false);
  const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);
  const [guidePrompt, setGuidePrompt] = useState("");
  const [guideBusy, setGuideBusy] = useState(false);
  const [guideResult, setGuideResult] = useState<{ readonly ok: boolean; readonly message: string } | null>(null);
  const sieveRef = useRef<HTMLDetailsElement>(null);
  const moreRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (projectId) void getLibraryStore(projectId).ensureLoaded();
  }, [projectId]);

  // 外点关闭筛选与「更多」两个浮层（pointerdown 捕获阶段，点中浮层内部不关闭；再次点摘要仍由原生 details 收起）。
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      const sieve = sieveRef.current;
      const more = moreRef.current;
      if (sieve?.open && !sieve.contains(target)) sieve.open = false;
      if (more?.open && !more.contains(target)) more.open = false;
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const items = libState.snapshot?.items ?? [];
  const counts = useMemo(() => stateCounts(items), [items]);
  const filtered = useMemo(() => items.filter(item => {
    if (statusFilter !== "all" && item.state !== statusFilter) return false;
    if (kind !== "all" && item.kind !== kind) return false;
    return matchesLibraryItem(item, query, "");
  }), [items, statusFilter, kind, query]);

  const libStore = projectId ? getLibraryStore(projectId) : null;
  const ordered = useMemo(() => [...filtered].sort((a, b) => Number(b.state === "pending") - Number(a.state === "pending")), [filtered]);
  const pendingItems = useMemo(() => ordered.filter(item => item.state === "pending"), [ordered]);
  const otherItems = useMemo(() => ordered.filter(item => item.state !== "pending"), [ordered]);
  const activeMatFilterCount = (statusFilter !== "all" ? 1 : 0) + (kind !== "all" ? 1 : 0);
  const defaultFilterOnly = statusFilter === DEFAULT_MATERIALS_STATUS_FILTER && kind === "all" && query.trim().length === 0;

  function setStatusFilter(next: StatusFilter): void {
    setStatusFilterState(next);
    rememberLiveProjectFilter(store, projectId, { status: next, kind });
    patchRailUiProject(projectId, { materials: { status: next as RailUiMaterialsStatus } });
  }

  function setKind(next: LibraryKind | "all"): void {
    setKindState(next);
    rememberLiveProjectFilter(store, projectId, { status: statusFilter, kind: next });
    patchRailUiProject(projectId, { materials: { kind: next } });
  }

  /** 重置恢复默认：状态在用、类别全部；搜索词是输入框内容，不随筛选重置清空。 */
  function resetFilters(): void {
    setStatusFilter(DEFAULT_MATERIALS_STATUS_FILTER);
    setKind("all");
  }

  /** 空态「清除筛选」：连同搜索词一起清空并显示全部状态，确保全部资料可达。 */
  function clearFilters(): void {
    setQuery("");
    setKind("all");
    setStatusFilter("all");
  }

  function closeSieve(restoreFocus: boolean): void {
    const el = sieveRef.current;
    if (!el) return;
    el.open = false;
    if (restoreFocus) el.querySelector("summary")?.focus();
  }

  function closeMore(restoreFocus: boolean): void {
    const el = moreRef.current;
    if (!el) return;
    el.open = false;
    if (restoreFocus) el.querySelector("summary")?.focus();
  }

  function openManager(itemId?: string, isNew = false): void {
    setManagerNew(isNew);
    setManagerOpen(true);
    if (itemId) setExpandedId(itemId);
  }

  const act = (mutation: LibraryMutation) => { void libStore?.mutate(mutation); };

  function toggleHideContent(): void {
    const next = !hideContent;
    setHideContent(next);
    writeHidden(next);
    if (!next && expandedId) {
      const current = items.find(entry => entry.id === expandedId);
      if (current && current.kind !== "credential" && current.state === "active" && libState.source.id !== current.id) {
        void libStore?.loadSource(current.id);
      }
    }
  }

  const copyGuidePrompt = async (text: string): Promise<void> => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(text);
      setGuideResult({ ok: true, message: "已复制提示词，可粘贴到当前会话输入框。" });
    } catch {
      setGuideResult({ ok: false, message: "复制未成功，请手动选择文本复制。" });
    }
  };

  const insertGuidePrompt = async (): Promise<void> => {
    const prompt = buildMaterialsGuidePrompt(state.context?.projectName, projectId);
    setGuidePrompt(prompt);
    setGuideResult(null);
    const writer = getActiveHostDraftWriter();
    const hostSessionId = typeof state.context?.hostSessionId === "string" ? state.context.hostSessionId.trim() : "";
    if (!writer) {
      setGuideResult({ ok: false, message: "当前环境暂不支持直接写入输入框草稿，请先点「复制提示词」。" });
      return;
    }
    if (!hostSessionId) {
      setGuideResult({ ok: false, message: "未找到当前会话的宿主标识，暂时无法写入输入框，请先点「复制提示词」。" });
      return;
    }
    setGuideBusy(true);
    try {
      const result = await writer(hostSessionId, prompt);
      if (result.ok) {
        if (viewingOther) {
          const title = typeof state.context?.sessionTitle === "string" && state.context.sessionTitle.trim()
            ? state.context.sessionTitle.trim()
            : "未命名会话";
          setGuideResult({
            ok: true,
            message: `已将使用教程放入当前查看会话（${title}）的输入框，并切换主窗口到该会话`,
          });
        } else {
          setGuideResult({ ok: true, message: "已把使用教程追加到当前会话输入框，可继续补充要求后发送。" });
        }
      } else {
        setGuideResult({ ok: false, message: result.message || "未能写入当前会话输入框，请先点「复制提示词」。" });
      }
    } catch {
      setGuideResult({ ok: false, message: "写入当前会话输入框时出错，未确认成功，请先点「复制提示词」。" });
    } finally {
      setGuideBusy(false);
    }
  };

  const renderRow = (item: LibraryItem) => (
    <MaterialRow key={item.id} item={item} projectId={projectId} expanded={expandedId === item.id} hideContent={hideContent}
      libState={libState} libStore={libStore} state={state} onToggle={() => {
        const willExpand = expandedId !== item.id;
        setExpandedId(willExpand ? item.id : null);
        if (willExpand && !hideContent && item.kind !== "credential" && item.state === "active") void libStore?.loadSource(item.id);
      }} act={act} confirmRotateId={confirmRotateId} setConfirmRotateId={setConfirmRotateId} />
  );

  return (
    <FeedbackLayer>
      <div className="sfr-root sfr-materials-workbench" aria-label="资料分段">
      <div className="sfr-row sfr-find sfr-index-search">
        <div className="sfr-search-field">
          <svg className="sfr-search-icon" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input aria-label="搜索资料" type="search" placeholder="搜索资料、路径…" className="sfr-grow" value={query}
            onChange={event => setQuery(event.target.value)} />
        </div>
        <button type="button" aria-label="新增资料" className="sfr-plus" onClick={() => openManager(undefined, true)}>＋ 新增</button>
      </div>
      <div className="sfr-row sfr-find sfr-materials-toolbar" style={{ position: "relative", flexWrap: "nowrap", alignItems: "center" }}>
        <details
          ref={sieveRef}
          className="sfr-sieve"
          style={{ position: "static" }}
          onToggle={event => {
            if (!(event.currentTarget as HTMLDetailsElement).open) return;
            if (moreRef.current) moreRef.current.open = false;
          }}
          onBlur={event=>{
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open=false;
          }}
          onKeyDown={event=>{
            if (event.key==="Escape") { event.preventDefault(); closeSieve(true); }
          }}
        >
          <summary aria-label="筛选项目资料" onClick={event => {
            // 即将展开筛选时同步收起「更多」，两个浮层互斥（不等异步 toggle）。
            const el = event.currentTarget.parentElement as HTMLDetailsElement | null;
            if (el && !el.open && moreRef.current) moreRef.current.open = false;
          }}><span>筛选{activeMatFilterCount > 0 ? ` · ${activeMatFilterCount}` : ""} · {ordered.length} 条</span><ChevronDownIcon size={14} /></summary>
          <div className="sfr-filter-options" style={{ top: "calc(100% + 4px)", left: 0, right: 0, bottom: "auto", width: "auto", maxHeight: "min(380px, 50vh)" }}>
            <div className="sfr-filter-label">状态</div>
            <div className="sfr-counts" role="group" aria-label="资料状态计数">
              {([
                ["all", "全部", counts.all], ["pending", "待确认", counts.pending], ["active", "在用", counts.active],
                ["archived", "已归档", counts.archived], ["ignored", "已忽略", counts.ignored],
              ] as Array<[StatusFilter, string, number]>).map(([key, label, count]) => (
                <button key={key} type="button" className="sfr-count-chip" aria-pressed={statusFilter === key}
                  onClick={() => setStatusFilter(key)}>{label} {count}</button>
              ))}
            </div>
            <div className="sfr-filter-label">类别</div>
            <div className="sfr-kind-chips" role="group" aria-label="资料类别筛选">
              <button type="button" aria-pressed={kind === "all"} onClick={() => setKind("all")}>全部</button>
              {KINDS.map(value => <button key={value} type="button" aria-pressed={kind === value}
                onClick={() => setKind(value)}>{categories[value].label}</button>)}
            </div>
            <div className="sfr-row sfr-filter-foot">
              <button type="button" className="sfr-filter-reset" onClick={resetFilters}>重置</button>
              <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary sfr-filter-apply" onClick={event=>{const menu=(event.currentTarget as HTMLElement).closest("details");if(menu){menu.open=false;menu.querySelector("summary")?.focus();}}}>显示 {ordered.length} 条</SfButton>
            </div>
          </div>
        </details>
        <button type="button" className="sf-btn sf-btn-sm sfr-eye-toggle" data-testid="materials-eye-toggle"
          aria-pressed={hideContent} aria-label="隐藏条目内容"
          title={hideContent ? "当前已隐藏条目内容，点击显示" : "隐藏条目内容"}
          onClick={toggleHideContent}>
          <EyeIcon off={hideContent} />
        </button>
        <button className="sfr-manage" type="button" aria-label="打开完整资料管理台" onClick={() => openManager()}>
          <span>管理</span>
          <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14 5h5v5M19 5l-8 8M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
          </svg>
        </button>
        <details
          ref={moreRef}
          className="sfr-more-menu"
          style={{ position: "relative" }}
          onToggle={event => {
            if (!(event.currentTarget as HTMLDetailsElement).open) return;
            if (sieveRef.current) sieveRef.current.open = false;
          }}
          onBlur={event => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false;
          }}
          onKeyDown={event => {
            if (event.key === "Escape") { event.preventDefault(); closeMore(true); }
          }}
        >
          <summary aria-label="更多资料操作" title="更多资料操作" onClick={event => {
            // 即将展开「更多」时同步收起筛选。
            const el = event.currentTarget.parentElement as HTMLDetailsElement | null;
            if (el && !el.open && sieveRef.current) sieveRef.current.open = false;
          }}>⋯</summary>
          <div className="sfr-materials-more-list" role="group" aria-label="更多资料操作列表">
            <button
              type="button"
              className="sf-btn sf-btn-sm sfr-materials-guide"
              aria-label="提示词"
              title="把项目资料使用教程放入当前会话输入框（追加不覆盖）"
              disabled={guideBusy}
              onClick={event => {
                const detailsEl = event.currentTarget.closest("details");
                if (detailsEl) detailsEl.open = false;
                void insertGuidePrompt();
              }}
            >
              <svg className="sfr-guide-menu-icon" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 5h16M4 12h10M4 19h7" /><path d="M18 14l3 3-3 3" />
              </svg>
              <span>提示词</span>
            </button>
          </div>
        </details>
      </div>
      {/* IN-018：教程结果走独立浮层（不占列表布局）。成功自动收起，失败保留复制与重试直到用户关闭。 */}
      {guideResult && (
        <Feedback
          key={`${guideResult.ok ? "ok" : "err"}:${guideResult.message}`}
          tone={guideResult.ok ? "ok" : "danger"}
          message={guideResult.message}
          onDismiss={() => setGuideResult(null)}
        >
          {!guideResult.ok && (
            <>
              <SfButton variant="secondary" size="sm" className="sf-btn sfr-guide-copy-btn" data-testid="materials-guide-copy"
                onClick={() => void copyGuidePrompt(guidePrompt || buildMaterialsGuidePrompt(state.context?.projectName, projectId))}>复制提示词</SfButton>
              <SfButton variant="secondary" size="sm" className="sf-btn sfr-guide-retry-btn" data-testid="materials-guide-retry"
                disabled={guideBusy} onClick={() => void insertGuidePrompt()}>重试写入</SfButton>
            </>
          )}
        </Feedback>
      )}
      {libState.loading && libState.snapshot === null && <p className="sfr-state"><SfLoading label="正在读取资料…" variant="inline" /></p>}
      {libState.error && <p className="sfr-error" role="alert">{libState.error}
        <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void libStore?.refresh()}>重试</SfButton></p>}
      {libState.message && <p className="sfr-notice">{libState.message}</p>}
      {libState.snapshot !== null && ordered.length === 0 && (
        counts.all === 0 ? (
          <div className="sfr-state sfr-empty" data-empty="none">
            <p>这个项目还没有资料。</p>
            <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary" onClick={() => openManager(undefined, true)}>新建资料</SfButton>
          </div>
        ) : (
          <div className="sfr-state sfr-empty" data-empty="filtered">
            <p>{defaultFilterOnly ? "当前没有在用的资料，清除筛选可查看全部。" : "没有符合当前筛选的资料，试试清除筛选。"}</p>
            <SfButton variant="secondary" size="sm" className="sf-btn" onClick={clearFilters}>清除筛选</SfButton>
          </div>
        )
      )}
      {counts.pending > 0 && <p className="sfr-notice sfr-pending-alert" role="status">
        有 {counts.pending} 条待确认资料，请先收录或忽略
      </p>}
      {ordered.length > 0 && (pendingItems.length > 0 || otherItems.length > 0) && (
        <div className="sfr-material-list">
          {pendingItems.length > 0 && (
            <section className="sfr-material-group" aria-label="待你确认资料">
              <GroupHeader label="待你确认" count={pendingItems.length} accentDot />
              {pendingItems.map(renderRow)}
            </section>
          )}
          {otherItems.length > 0 && (
            <section className="sfr-material-group" aria-label="项目资料列表">
              <GroupHeader label="资料列表" count={otherItems.length} />
              {otherItems.map(renderRow)}
            </section>
          )}
        </div>
      )}
      <LibraryManagerModal open={managerOpen} projectId={projectId ?? ""}
        projectName={state.context?.projectName ?? undefined} itemId={expandedId ?? undefined} initialNew={managerNew}
        onClose={() => setManagerOpen(false)} />
      </div>
    </FeedbackLayer>
  );
}

function MaterialRow({ item, projectId, expanded, hideContent, libState, libStore, state, onToggle, act, confirmRotateId, setConfirmRotateId }: {
  item: LibraryItem; projectId: string | null; expanded: boolean; hideContent: boolean; libState: ReturnType<typeof useLibraryCoreState>;
  libStore: ReturnType<typeof getLibraryStore> | null; state: SidebarRailState; onToggle: () => void;
  act: (mutation: LibraryMutation) => void;
  confirmRotateId: string | null; setConfirmRotateId: (id: string | null) => void;
}) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const credential = item.kind === "credential";
  const pending = item.state === "pending";
  const active = item.state === "active";
  const sessionUid = typeof state.sessionUid === "string" ? state.sessionUid.trim() : "";
  // 真实共享语义：shared=true 表示项目内全部成员会话可读（后端只保留 author 的 readers 行）；
  // 没有当前项目关联或 readers 为空时才是「仅本人」，不能把 shared=true 显示成未授权。
  const projectLink = projectId ? item.links.find(link => link.projectId === projectId) ?? null : null;
  const credentialShared = credential && projectLink?.shared === true;
  const credentialReaders = projectLink?.readers.length ?? 0;
  const credentialScope = credentialShared ? "项目共享" : credentialReaders > 0 ? `指定会话（${credentialReaders} 个）` : "仅本人";
  const label = categories[item.kind]?.label ?? item.kind;
  const source = active && libState.source.id === item.id ? libState.source : null;
  const summary = isSessionNote(item)
    ? ((item.note || "").replace(/\s+/g, " ").trim().slice(0, 80) || item.title || "会话便签")
    : (item.location || item.account || item.note || "—");
  const copyLocation = async (): Promise<void> => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(item.location);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  const maskedCard = (
    <div className="sfr-card sfr-material-detail">
      <p className="sfr-muted" data-testid={`material-masked-${item.id}`}>内容已隐藏，点击上方小眼睛可重新显示。</p>
    </div>
  );

  return (
    <article className="sfr-material sfr-material-row" aria-label={`资料-${item.id}`} data-state={item.state}>
      <button type="button" className="sfr-material-head sfr-grow" aria-expanded={expanded} onClick={onToggle}>
        <span className="sfr-material-icon" aria-hidden="true"><KindLineIcon kind={item.kind} /></span>
        <strong>{item.title}</strong>
        <span className="sfr-kind">{pending || item.state!=="active" ? stateLabels[item.state] : isSessionNote(item) ? "会话便签" : label}</span>
        <span className="sfr-material-chevron" aria-hidden="true"><ChevronRightIcon size={16} rotated={expanded} /></span>
        {!hideContent && (
          <span className="sfr-material-sub">
            <span className="sfr-muted sfr-ellipsis">{summary}</span>
          </span>
        )}
      </button>
      {pending && <div className="sfr-actions sfr-material-pending-actions">
        {credential && item.conflict ? (
          confirmRotateId === item.id
            ? <>
                <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary sfr-btn-accept" disabled={libState.busy} onClick={() => { act({ action: "rotate", id: item.id, version: item.version, targetId: item.conflict!.id, targetVersion: item.conflict!.version }); setConfirmRotateId(null); }}>确认更新原凭据</SfButton>
                <SfButton variant="ghost" size="sm" className="sf-btn sfr-btn-ignore" onClick={() => setConfirmRotateId(null)}>取消</SfButton>
              </>
            : <SfButton variant="secondary" size="sm" className="sf-btn sfr-btn-accept" disabled={libState.busy} onClick={() => setConfirmRotateId(item.id)}>更新原凭据</SfButton>
        ) : (
          <>
            <SfButton variant="secondary" size="sm" className="sf-btn sfr-btn-accept" disabled={libState.busy} onClick={() => act({ action: "accept", id: item.id, version: item.version })}>收录</SfButton>
            <SfButton variant="ghost" size="sm" className="sf-btn sfr-btn-ignore" disabled={libState.busy} onClick={() => act({ action: "ignore", id: item.id, version: item.version })}>忽略</SfButton>
          </>
        )}
      </div>}
      {expanded && <div className="sfr-material-facts">{label} · {stateLabels[item.state]}{isSessionNote(item) ? " · 会话便签" : ""}</div>}
      {expanded && pending && (hideContent ? maskedCard : (
        <div className="sfr-card sfr-material-detail" data-testid={`material-pending-${item.id}`}>
          {item.location && <p className="sfr-preview" data-testid={`material-location-${item.id}`}>{item.location}</p>}
          {item.note && (
            <p className="sfr-muted" data-testid={`material-note-${item.id}`} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.note}</p>
          )}
          {!item.location && !item.note && <p className="sfr-muted">无路径或说明，可直接收录或忽略。</p>}
        </div>
      ))}
      {expanded && !pending && credential && <div className="sfr-card sfr-material-detail">
        {credentialShared ? (
          <p className="sfr-muted" data-testid={`material-credential-shared-${item.id}`}>
            凭据仅显示元信息。访问范围：项目共享，全体成员会话可用。
          </p>
        ) : (
          <>
            <p className="sfr-muted">凭据仅显示元信息，可在上方授权本会话使用。</p>
            <p className="sfr-muted" data-testid={`material-credential-scope-${item.id}`}>访问范围：{credentialScope}</p>
            <SfButton variant="secondary" size="sm" className="sf-btn"
              data-testid={`material-authorize-${item.id}`}
              disabled={libState.busy || !sessionUid}
              aria-describedby={!sessionUid ? `material-credential-no-session-${item.id}` : undefined}
              onClick={() => { if (sessionUid) void libStore?.authorizeForSession(item.id, sessionUid); }}>授权本会话使用</SfButton>
            {!sessionUid && (
              <p className="sfr-muted" id={`material-credential-no-session-${item.id}`} data-testid={`material-credential-no-session-${item.id}`}>
                当前没有绑定会话，无法授权本会话使用；请先在右栏绑定或选择一个会话。
              </p>
            )}
          </>
        )}
      </div>}
      {expanded && !pending && !credential && active && (hideContent ? maskedCard : <div className="sfr-card sfr-material-detail">
        {item.location && <p className="sfr-muted sfr-detail-location" style={{ overflowWrap: "anywhere" }} data-testid={`material-location-${item.id}`}>{item.location}</p>}
        {source?.loading && <p className="sfr-state"><SfLoading label="正在读取正文…" variant="inline" /></p>}
        {source?.error && <p className="sfr-error" role="status">正文读取失败：{source.error}</p>}
        {source && !source.loading && !source.error && <p className="sfr-preview">{source.text || item.note || "（没有正文）"}</p>}
        {source?.truncated && <p className="sfr-muted">内容已截断</p>}
        {!source && item.note && <p className="sfr-preview">{item.note}</p>}
        {item.location && <div className="sfr-actions">
          <SfButton variant="secondary" size="sm" className="sf-btn" data-testid={`material-copy-path-${item.id}`} onClick={() => void copyLocation()}>
            {copyState === "copied" ? "已复制路径" : "复制路径"}
          </SfButton>
          {copyState === "failed" && <span className="sfr-muted" role="status">复制未成功，请手动复制路径。</span>}
        </div>}
      </div>)}
      {expanded && !pending && !credential && !active && (hideContent ? maskedCard : <div className="sfr-card sfr-material-detail">
        {item.location && <p className="sfr-preview" data-testid={`material-location-${item.id}`}>{item.location}</p>}
        {item.note && <p className="sfr-muted" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.note}</p>}
        {!item.location && !item.note && <p className="sfr-muted">这条资料当前为「{stateLabels[item.state]}」状态，暂无更多信息。</p>}
      </div>)}
    </article>
  );
}
