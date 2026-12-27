/**
 * 3.0 右侧栏「资料」工作台 — reads the shared library-core snapshot (never the old
 * /n1/rail/materials search endpoint). Counts, all-8-kind chips, multi-term AND search,
 * inline pending accept/ignore, preview via /library/source, and credential authorisation.
 */
import { useEffect, useMemo, useState } from "react";
import type { LibraryItem, LibraryKind, LibraryMutation } from "../../domain/library.ts";
import { getLibraryStore } from "../library-core/store.ts";
import { useLibraryCoreState } from "../library-core/react.ts";
import { categories, isSessionNote, matchesLibraryItem, stateCounts, stateLabels } from "../library-core/view.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import { LibraryManagerModal } from "../library-core/LibraryManagerModal.tsx";

export interface MaterialsPaneProps { store: SidebarRailStore; state: SidebarRailState }

type StatusFilter = "all" | "pending" | "active" | "archived" | "ignored";
const KINDS: LibraryKind[] = ["credential", "machine", "workspace", "dependency", "document", "artifact", "service", "note"];

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "操作失败，请稍后重试";
}

export function MaterialsPane({ store, state }: MaterialsPaneProps) {
  const projectId = state.context?.projectId ?? null;
  const libState = useLibraryCoreState(projectId);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [kind, setKind] = useState<LibraryKind | "all">("all");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerNew, setManagerNew] = useState(false);
  const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);

  useEffect(() => {
    if (projectId) void getLibraryStore(projectId).ensureLoaded();
  }, [projectId]);

  const items = libState.snapshot?.items ?? [];
  const counts = useMemo(() => stateCounts(items), [items]);
  const filtered = useMemo(() => items.filter(item => {
    if (statusFilter !== "all" && item.state !== statusFilter) return false;
    if (kind !== "all" && item.kind !== kind) return false;
    return matchesLibraryItem(item, query, "");
  }), [items, statusFilter, kind, query]);

  const libStore = projectId ? getLibraryStore(projectId) : null;
  const ordered = useMemo(() => [...filtered].sort((a, b) => Number(b.state === "pending") - Number(a.state === "pending")), [filtered]);

  function openManager(itemId?: string, isNew = false): void {
    setManagerNew(isNew);
    setManagerOpen(true);
    if (itemId) setExpandedId(itemId);
  }

  const act = (mutation: LibraryMutation) => { void libStore?.mutate(mutation); };

  return (
    <div className="sfr-root sfr-materials-workbench" aria-label="资料分段">
      <div className="sfr-counts" role="group" aria-label="资料状态计数">
        {([
          ["all", "全部", counts.all], ["pending", "待确认", counts.pending], ["active", "在用", counts.active],
          ["archived", "已归档", counts.archived], ["ignored", "已忽略", counts.ignored],
        ] as Array<[StatusFilter, string, number]>).map(([key, label, count]) => (
          <button key={key} type="button" className="sfr-count-chip" aria-pressed={statusFilter === key}
            onClick={() => setStatusFilter(key)}>{label} {count}</button>
        ))}
      </div>
      {counts.pending > 0 && <p className="sfr-notice sfr-pending-alert" role="status">
        有 {counts.pending} 条待确认资料，请先收录或忽略
      </p>}
      <div className="sfr-row">
        <input aria-label="搜索资料" placeholder="搜索资料（多个词用空格分开）" className="sfr-grow" value={query}
          onChange={event => setQuery(event.target.value)} />
        <button type="button" onClick={() => openManager(undefined, true)}>新增资料</button>
        <button type="button" onClick={() => openManager()}>打开完整资料管理台</button>
      </div>
      <div className="sfr-kind-chips" role="group" aria-label="资料类别筛选">
        <button type="button" aria-pressed={kind === "all"} onClick={() => setKind("all")}>全部</button>
        {KINDS.map(value => <button key={value} type="button" aria-pressed={kind === value}
          onClick={() => setKind(value)}>{categories[value].label}</button>)}
      </div>
      {libState.loading && libState.snapshot === null && <p className="sfr-state">正在读取资料…</p>}
      {libState.error && <p className="sfr-error" role="alert">{libState.error}
        <button type="button" onClick={() => void libStore?.refresh()}>重试</button></p>}
      {libState.message && <p className="sfr-notice">{libState.message}</p>}
      {libState.snapshot !== null && ordered.length === 0 && <p className="sfr-state">
        {query.trim() || kind !== "all" || statusFilter !== "all" ? "没有匹配的资料，试试清除筛选。" : "这个项目还没有资料。"}
      </p>}
      {ordered.map(item => <MaterialRow key={item.id} item={item} expanded={expandedId === item.id}
        libState={libState} libStore={libStore} store={store} state={state} onToggle={() => {
          setExpandedId(expandedId === item.id ? null : item.id);
          if (expandedId !== item.id && item.kind !== "credential") void libStore?.loadSource(item.id);
        }} act={act} confirmRotateId={confirmRotateId} setConfirmRotateId={setConfirmRotateId} />)}
      <LibraryManagerModal open={managerOpen} projectId={projectId ?? ""}
        projectName={state.context?.projectName ?? undefined} itemId={expandedId ?? undefined} initialNew={managerNew}
        onClose={() => setManagerOpen(false)} />
    </div>
  );
}

function MaterialRow({ item, expanded, libState, libStore, store, state, onToggle, act, confirmRotateId, setConfirmRotateId }: {
  item: LibraryItem; expanded: boolean; libState: ReturnType<typeof useLibraryCoreState>;
  libStore: ReturnType<typeof getLibraryStore> | null; store: SidebarRailStore; state: SidebarRailState; onToggle: () => void;
  act: (mutation: LibraryMutation) => void;
  confirmRotateId: string | null; setConfirmRotateId: (id: string | null) => void;
}) {
  const credential = item.kind === "credential";
  const pending = item.state === "pending";
  const label = categories[item.kind]?.label ?? item.kind;
  const source = libState.source.id === item.id ? libState.source : null;
  const summary = item.location || item.account || item.note || "—";

  return (
    <article className="sfr-material sfr-material-row" aria-label={`资料-${item.id}`} data-state={item.state}>
      <button type="button" className="sfr-material-head sfr-grow" aria-expanded={expanded} onClick={onToggle}>
        <strong>{item.title}</strong>
        <span className="sfr-chip">{label}</span>
        <span className="sfr-chip">{stateLabels[item.state]}</span>
        {isSessionNote(item) && <span className="sfr-chip">会话便签</span>}
        <span className="sfr-muted sfr-ellipsis">{summary}</span>
      </button>
      {pending && <div className="sfr-actions">
        {credential && item.conflict ? (
          confirmRotateId === item.id
            ? <><button type="button" onClick={() => { act({ action: "rotate", id: item.id, version: item.version, targetId: item.conflict!.id, targetVersion: item.conflict!.version }); setConfirmRotateId(null); }}>确认更新原凭据</button>
              <button type="button" onClick={() => setConfirmRotateId(null)}>取消</button></>
            : <button type="button" onClick={() => setConfirmRotateId(item.id)}>更新原凭据</button>
        ) : (
          <>
            <button type="button" onClick={() => act({ action: "accept", id: item.id, version: item.version })}>收录</button>
            <button type="button" onClick={() => act({ action: "ignore", id: item.id, version: item.version })}>忽略</button>
          </>
        )}
      </div>}
      {expanded && credential && <div className="sfr-card">
        <p className="sfr-muted">凭据仅显示元信息，不提供明文预览，也不能加入引用篮。</p>
        <button type="button" disabled={libState.busy} onClick={() => { if (state.sessionUid) void libStore?.authorizeForSession(item.id, state.sessionUid); }}>授权本会话使用</button>
      </div>}
      {expanded && !credential && <div className="sfr-card">
        {libState.source.id === item.id && libState.source.loading && <p className="sfr-state">正在读取正文…</p>}
        {source?.error && <p className="sfr-error">{source.error}</p>}
        {source && !source.loading && !source.error && <p className="sfr-preview">{source.text || item.note || "（没有正文）"}</p>}
        {source?.truncated && <p className="sfr-muted">内容已截断，仅展示预览。</p>}
        {!source && item.note && <p className="sfr-preview">{item.note}</p>}
        <div className="sfr-actions">
          <button type="button" onClick={() => store.addToBasket({ kind: "material", refId: item.id, label: item.title })}>加入引用篮</button>
        </div>
      </div>}
    </article>
  );
}
