/**
 * SuperFish v2.3 `记忆与知识` (Human + AI Shared Second Brain) Console Page.
 *
 * v2.3 Hardening Upgrades:
 *  - Request-sequence race protection on `loadDocDetail` so slow responses never overwrite current doc.
 *  - Zero silent error swallowing across privacy toggles, batch rollback, and doc detail loads.
 *  - ARIA `role="tablist"` / `role="tab"` on sub-tabs, natural Chinese scope placeholder.
 */
import { useCallback, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  superfishApi,
  type MemoryEntryDto,
  type StorageReconcileOverviewDto,
  type VaultBrokenLinkDto,
  type VaultDocDetailDto,
  type VaultDocSummaryDto,
  type VaultImportBatchDto,
} from "../api.ts";
import { ChevronRightIcon, FolderIcon } from "../components/Icons.tsx";
import { Badge, ErrorBanner, NoticeBanner } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { MissingVaultDocsPanel } from "../components/managed-storage/MissingVaultDocsPanel.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH } from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { DualBrainGraphTab } from "./memory/graph/DualBrainGraphTab.tsx";

type SubTab = "memories" | "vault" | "graph" | "ingest" | "broken_links";

/** Reserved extension points for future native collaborative writing & task dispatch. */
export interface VaultExtensionSlots {
  readonly DocumentEditorSlot?: (props: { readonly doc: VaultDocDetailDto }) => ReactNode;
  readonly SelectionToTaskAction?: (props: { readonly docId: string; readonly selectedText: string }) => ReactNode;
}

interface VaultFolderNode {
  readonly path: string;
  readonly name: string;
  readonly folders: VaultFolderNode[];
  readonly docs: VaultDocSummaryDto[];
  totalDocs: number;
}

/**
 * `Intl.Collator` construction is expensive and the tree re-sorts up to 1000
 * documents on every keystroke, so one collator lives at module scope forever.
 */
const ZH_COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true });

/** Stable empty fallbacks: keeps `useMemo` dependencies referentially stable. */
const EMPTY_VAULT_DOCS: readonly VaultDocSummaryDto[] = [];
const EMPTY_MEMORIES: readonly MemoryEntryDto[] = [];
const EMPTY_BROKEN_LINKS: readonly VaultBrokenLinkDto[] = [];
const EMPTY_BATCHES: readonly VaultImportBatchDto[] = [];
/** Memory cards rendered before the explicit 「展开全部」 click. */
const MEMORY_PAGE_SIZE = 40;

function buildVaultTree(docs: readonly VaultDocSummaryDto[]): VaultFolderNode {
  const root: VaultFolderNode = { path: "", name: "全部知识库", folders: [], docs: [], totalDocs: 0 };
  const folderMap = new Map<string, VaultFolderNode>([["", root]]);

  const getOrCreateFolder = (dirPath: string): VaultFolderNode => {
    const existing = folderMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1] ?? dirPath;
    const parentPath = parts.slice(0, -1).join("/");
    const parent = getOrCreateFolder(parentPath);
    const created: VaultFolderNode = { path: dirPath, name, folders: [], docs: [], totalDocs: 0 };
    parent.folders.push(created);
    folderMap.set(dirPath, created);
    return created;
  };

  for (const doc of docs) {
    const cleanRel = doc.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = cleanRel.split("/");
    const dirPath = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    const target = getOrCreateFolder(dirPath);
    target.docs.push(doc);
  }

  const sortAndCount = (node: VaultFolderNode): number => {
    node.folders.sort((a, b) => ZH_COLLATOR.compare(a.name, b.name));
    node.docs.sort((a, b) => ZH_COLLATOR.compare(a.title, b.title));
    let count = node.docs.length;
    for (const child of node.folders) {
      count += sortAndCount(child);
    }
    node.totalDocs = count;
    return count;
  };
  sortAndCount(root);
  return root;
}

function collectFolderPaths(node: VaultFolderNode, out: Set<string>): void {
  if (node.path) out.add(node.path);
  for (const child of node.folders) collectFolderPaths(child, out);
}

function ancestorFolderPaths(relPath: string): string[] {
  const parts = relPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/");
  const res: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    res.push(parts.slice(0, i + 1).join("/"));
  }
  return res;
}

const MEM_KIND_OPTIONS: readonly SfSelectOption[] = (
  ["fact", "rule", "lesson", "procedure", "preference"] as const
).map((value) => ({ value, label: MEMORY_KIND_LONG_ZH[value] ?? value }));

const BATCH_SOURCE_OPTIONS: readonly SfSelectOption<"feishu" | "markdown" | "ai_ingest">[] = [
  { value: "feishu", label: "飞书文档" },
  { value: "markdown", label: "外部 Markdown" },
  { value: "ai_ingest", label: "AI 整理录入" },
];

export function MemoryVaultPage(props: {
  /** Keep-Alive gate: a hidden page issues no requests. */
  readonly isActive?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOpenSearch: () => void;
  /** One-click jump to 「设置 → 存储与语料」 for a missing vault root (fix A). */
  readonly onGoToStorageSettings?: () => void;
  readonly onOverviewChanged?: () => void;
  readonly extensions?: VaultExtensionSlots;
}): ReactNode {
  const isActive = props.isActive !== false;
  const [subTab, setSubTab] = useState<SubTab>("vault");
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [vaultFilter, setVaultFilter] = useState<string>("");
  // Typing must never rebuild a 1000-document tree on the keystroke itself.
  const deferredVaultFilter = useDeferredValue(vaultFilter);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [memoriesExpanded, setMemoriesExpanded] = useState<boolean>(false);
  /** The dual-brain SVG canvas is heavy (≈156KB payload): mount once, then keep alive. */
  const [graphVisited, setGraphVisited] = useState<boolean>(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Add Memory form
  const [creatingMem, setCreatingMem] = useState<boolean>(false);
  const [memTitle, setMemTitle] = useState<string>("");
  const [memBody, setMemBody] = useState<string>("");
  const [memScopeId, setMemScopeId] = useState<string>("");
  const [memKind, setMemKind] = useState<string>("fact");
  const [memAiVisible, setMemAiVisible] = useState<boolean>(true);

  // AI Batch Ingestion form
  const [batchLabel, setBatchLabel] = useState<string>("");
  const [batchSourceKind, setBatchSourceKind] = useState<"feishu" | "markdown" | "ai_ingest">("feishu");
  const [batchFilePath, setBatchFilePath] = useState<string>("inbox/飞书笔记.md");
  const [batchContent, setBatchContent] = useState<string>("");
  const [batchAiVisible, setBatchAiVisible] = useState<boolean>(true);

  // Disk reconcile & missing vault doc self-healing
  const [reconcileData, setReconcileData] = useState<StorageReconcileOverviewDto | null>(null);
  const [reconciling, setReconciling] = useState<boolean>(false);
  const [showReconcilePanel, setShowReconcilePanel] = useState<boolean>(false);

  // ── Per-resource SWR lanes ────────────────────────────────────────────────
  // First paint touches exactly ONE endpoint (`/vault/docs?limit=1000`); the
  // other three subtabs load on demand and then live in the module cache, so a
  // revisit is a 0ms hit instead of another 108KB round trip.
  const docsQuery = useSwrSuperfish<readonly VaultDocSummaryDto[]>("/vault/docs?limit=1000", {
    enabled: isActive,
    staleTimeMs: 30_000,
  });
  const memoriesQuery = useSwrSuperfish<readonly MemoryEntryDto[]>("/memories?limit=120", {
    enabled: isActive && subTab === "memories",
    staleTimeMs: 30_000,
  });
  const brokenLinksQuery = useSwrSuperfish<readonly VaultBrokenLinkDto[]>("/vault/broken-links", {
    enabled: isActive && subTab === "broken_links",
    staleTimeMs: 30_000,
  });
  const batchesQuery = useSwrSuperfish<readonly VaultImportBatchDto[]>("/vault/batches", {
    enabled: isActive && subTab === "ingest",
    staleTimeMs: 20_000,
  });
  const docQuery = useSwrSuperfish<VaultDocDetailDto>(
    selectedDocId ? `/vault/docs/${encodeURIComponent(selectedDocId)}` : "",
    { enabled: isActive && subTab === "vault" && selectedDocId.length > 0, staleTimeMs: 30_000 },
  );

  const vaultDocs = docsQuery.data ?? EMPTY_VAULT_DOCS;
  const memories = memoriesQuery.data ?? EMPTY_MEMORIES;
  const brokenLinks = brokenLinksQuery.data ?? EMPTY_BROKEN_LINKS;
  const batches = batchesQuery.data ?? EMPTY_BATCHES;
  const docDetail = docQuery.data;

  const refreshDocs = docsQuery.refresh;
  const refreshMemories = memoriesQuery.refresh;
  const refreshBrokenLinks = brokenLinksQuery.refresh;
  const refreshBatches = batchesQuery.refresh;

  /**
   * Disk reconcile is now strictly human-triggered (`force` = fresh scan).
   * Entering this page used to fire a 542ms synchronous `existsSync/statSync`
   * sweep over every vault document, which is what produced both the stall and
   * the false 「整目录缺失」 alarm on a freshly initialised profile.
   */
  const runVaultReconcile = useCallback(async (showFeedback: boolean) => {
    setReconciling(true);
    const res = await superfishApi.reconcileStorage(true);
    setReconciling(false);
    if (!res.ok) {
      if (showFeedback) {
        setError({ code: res.code, message: `磁盘对账失败：${res.message}` });
      }
      return;
    }
    setReconcileData(res.data);
    const missingCount = res.data.missingVaultDocs.length;
    const rootMissing = res.data.report.issues.some((i) => i.code === "vault_root_missing");
    if (missingCount > 0 || rootMissing) {
      setShowReconcilePanel(true);
    }
    if (showFeedback) {
      setNotice(
        rootMissing
          ? "磁盘对账完成：检测到知识库根目录缺失，请前往「设置 → 存储与语料」重绑目录。"
          : missingCount > 0
            ? `磁盘对账完成：检测到 ${missingCount} 篇知识库文档在磁盘缺失，可一键还原或确认永久删除。`
            : "磁盘对账完成：个人知识库所有文档均与磁盘一致。",
      );
    }
  }, []);

  // First document auto-selected once the tree arrives (never on a stale list).
  useEffect(() => {
    const list = docsQuery.data;
    if (!list || list.length === 0) return;
    setSelectedDocId((prev) => {
      if (prev && list.some((d) => d.docId === prev)) return prev;
      const rootDoc = list.find((d) => !d.relPath.includes("/")) ?? list[0];
      return rootDoc?.docId ?? "";
    });
  }, [docsQuery.data]);

  // The dual-brain canvas mounts on first visit only, then stays mounted.
  useEffect(() => {
    if (subTab === "graph") setGraphVisited(true);
  }, [subTab]);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of vaultDocs) {
      if (d.category && d.category.trim()) {
        counts.set(d.category.trim(), (counts.get(d.category.trim()) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [vaultDocs]);

  const filteredVaultDocs = useMemo(() => {
    const q = deferredVaultFilter.trim().toLowerCase();
    return vaultDocs.filter((d) => {
      if (categoryFilter !== "all" && (d.category ?? "") !== categoryFilter) return false;
      if (!q) return true;
      return d.title.toLowerCase().includes(q) || d.relPath.toLowerCase().includes(q);
    });
  }, [vaultDocs, deferredVaultFilter, categoryFilter]);

  const vaultTree = useMemo(() => buildVaultTree(filteredVaultDocs), [filteredVaultDocs]);

  const isSearching = deferredVaultFilter.trim().length > 0 || categoryFilter !== "all";

  /** 120 memory cards is a lot of DOM: render 40, expand on demand. */
  const visibleMemories = useMemo(
    () => (memoriesExpanded ? memories : memories.slice(0, MEMORY_PAGE_SIZE)),
    [memories, memoriesExpanded],
  );

  const toggleFolder = (path: string): void => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const expandAllFolders = (): void => {
    const all = new Set<string>();
    collectFolderPaths(vaultTree, all);
    setExpandedFolders(all);
  };

  const collapseAllFolders = (): void => {
    setExpandedFolders(new Set());
  };

  const openVaultDoc = (docId: string, relPath?: string): void => {
    setSelectedDocId(docId);
    if (relPath) {
      const ancestors = ancestorFolderPaths(relPath);
      if (ancestors.length > 0) {
        setExpandedFolders((prev) => {
          const next = new Set(prev);
          for (const a of ancestors) next.add(a);
          return next;
        });
      }
    }
  };

  const handleCreateMemory = async (): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<{ readonly entry: MemoryEntryDto }>(
      "/memories",
      jsonRequestInit({
        scopeKind: "project",
        scopeId: memScopeId.trim() || "default",
        kind: memKind,
        title: memTitle.trim(),
        body: memBody.trim(),
        aiVisible: memAiVisible,
      }),
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingMem(false);
    setMemTitle("");
    setMemBody("");
    setNotice(`已记录记忆「${res.data.entry.title}」`);
    await Promise.all([refreshMemories(), refreshDocs()]);
    props.onOverviewChanged?.();
  };

  const handleToggleMemoryPrivacy = async (m: MemoryEntryDto): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<MemoryEntryDto>(
      `/memories/${encodeURIComponent(m.entryId)}/visibility`,
      jsonRequestInit({ aiVisible: !m.aiVisible }, "PATCH"),
    );
    if (!res.ok) {
      setError({ code: res.code, message: `切换记忆可见性失败：${res.message}` });
      return;
    }
    setNotice(`记忆「${m.title}」已设为「${!m.aiVisible ? "AI 可见" : "仅自己可见"}」`);
    await refreshMemories();
  };

  const handleToggleDocPrivacy = async (doc: VaultDocDetailDto): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultDocDetailDto>(
      `/vault/docs/${encodeURIComponent(doc.docId)}/visibility`,
      jsonRequestInit({ aiVisible: !doc.aiVisible }, "PATCH"),
    );
    if (!res.ok) {
      setError({ code: res.code, message: `切换文档可见性失败：${res.message}` });
      return;
    }
    docQuery.mutate(res.data);
    setNotice(`文档「${doc.title}」已设为「${res.data.aiVisible ? "AI 可见" : "仅自己可见"}」`);
    await refreshDocs();
  };

  const handleIngestBatch = async (): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultImportBatchDto>(
      "/vault/ingest",
      jsonRequestInit({
        sourceKind: batchSourceKind,
        sourceLabel: batchLabel.trim() || "飞书文档录入",
        files: [
          {
            relPath: batchFilePath.trim(),
            content: batchContent,
            aiVisible: batchAiVisible,
          },
        ],
      }),
    );
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setBatchLabel("");
    setBatchContent("");
    setNotice(`已原子落盘写入个人知识库（${res.data.files.length} 个标准 Markdown 文件），支持随时整批回滚`);
    await Promise.all([refreshBatches(), refreshDocs()]);
    props.onOverviewChanged?.();
  };

  const handleRollbackBatch = async (batchId: string): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultImportBatchDto>(
      `/vault/batches/${encodeURIComponent(batchId)}/rollback`,
      jsonRequestInit({ reason: "owner_console_rollback" }),
    );
    if (!res.ok) {
      setError({ code: res.code, message: `整批回滚失败：${res.message}` });
      return;
    }
    setNotice("已整批回滚，对应磁盘 Markdown 文件与索引已撤回");
    await Promise.all([refreshBatches(), refreshDocs()]);
    props.onOverviewChanged?.();
  };

  const missingVaultDocs = reconcileData?.missingVaultDocs ?? [];
  const missingRootIssues = useMemo(
    () => (reconcileData?.report.issues ?? []).filter((i) => i.code === "vault_root_missing"),
    [reconcileData?.report.issues],
  );
  const vaultRootMissing =
    // STRICTLY the presence of a real `vault_root_missing` issue. `vaultRootPresent
    // === false` alone means "not created yet" on a new profile — never an alarm.
    missingRootIssues.length > 0;

  const renderFolderTree = (node: VaultFolderNode, depth: number): ReactNode => {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        {node.folders.map((folder) => {
          const isOpen = isSearching || expandedFolders.has(folder.path);
          return (
            <div key={folder.path} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <button
                type="button"
                onClick={() => toggleFolder(folder.path)}
                style={{
                  appearance: "none",
                  border: "none",
                  background: "transparent",
                  color: "var(--sf-ink)",
                  font: "inherit",
                  fontSize: 12.5,
                  fontWeight: 600,
                  padding: `6px 8px 6px ${8 + depth * 14}px`,
                  borderRadius: 7,
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 6,
                  textAlign: "left",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <ChevronRightIcon rotated={isOpen} />
                  <FolderIcon />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{folder.name}</span>
                </span>
                <span className="sf-num" style={{ fontSize: 11, color: "var(--sf-ink-3)", flexShrink: 0 }}>
                  {folder.totalDocs}
                </span>
              </button>
              {isOpen && renderFolderTree(folder, depth + 1)}
            </div>
          );
        })}

        {node.docs.map((d) => {
          const active = d.docId === selectedDocId;
          return (
            <button
              key={d.docId}
              type="button"
              className="sf-list-item"
              data-active={active}
              onClick={() => setSelectedDocId(d.docId)}
              style={{
                padding: `5px 8px 5px ${14 + depth * 14}px`,
                gap: 2,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                <span style={{ fontSize: 12.5, fontWeight: active ? 600 : 450, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {d.title}
                </span>
                {!d.aiVisible && <Badge tone="warn">私密</Badge>}
              </div>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void refreshDocs()} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* Top sub-tabs + instant Cmd+K launcher */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div className="sf-tabs" role="tablist" aria-label="记忆与知识子视图">
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "vault"} onClick={() => setSubTab("vault")}>
            个人知识库 ({vaultDocs.length})
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "memories"} onClick={() => setSubTab("memories")}>
            记忆条目{memoriesQuery.data ? ` (${memories.length})` : ""}
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "graph"} onClick={() => setSubTab("graph")}>
            双脑图谱
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "ingest"} onClick={() => setSubTab("ingest")}>
            批量录入{batchesQuery.data ? ` (${batches.length})` : ""}
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "broken_links"} onClick={() => setSubTab("broken_links")}>
            断链巡检 {brokenLinks.length > 0 && <Badge tone="warn">{brokenLinks.length}</Badge>}
          </button>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sf-btn"
            disabled={reconciling}
            onClick={() => void runVaultReconcile(true)}
            title="核对知识库文档与本地磁盘状态，支持缺失文档还原或确认永久删除"
          >
            {reconciling ? "对账中…" : "磁盘对账"}
            {(missingVaultDocs.length > 0 || vaultRootMissing) && (
              <Badge tone={vaultRootMissing ? "danger" : "warn"}>
                {vaultRootMissing ? "目录缺失" : `${missingVaultDocs.length} 缺失`}
              </Badge>
            )}
          </button>
          <button type="button" className="sf-btn" onClick={props.onOpenSearch}>
            联合检索（⌘K / Ctrl+K）
          </button>
        </div>
      </div>

      {/* ── SubTab 1: Personal Knowledge Base (Multi-Level Collapsible Folder Tree) ── */}
      {subTab === "vault" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Non-intrusive Disk Reconciliation & Self-Healing Banner */}
          {(vaultRootMissing || missingVaultDocs.length > 0) && (
            <div
              className="sf-card"
              style={{
                padding: "11px 14px",
                borderColor: vaultRootMissing ? "var(--sf-danger-border)" : "var(--sf-warn-border)",
                background: vaultRootMissing ? "var(--sf-danger-soft)" : "var(--sf-warn-soft)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                  <Badge tone={vaultRootMissing ? "danger" : "warn"}>
                    {vaultRootMissing ? "知识库整目录缺失" : `磁盘对账发现 ${missingVaultDocs.length} 篇文档缺失`}
                  </Badge>
                  <span style={{ fontSize: 12.5, color: "var(--sf-ink)" }}>
                    {vaultRootMissing
                      ? "当前托管或绑定的知识库目录在磁盘上不存在，请前往「设置 → 存储与语料」重绑新目录，库内历史快照不会丢失。"
                      : "检测到以下知识库文件已从磁盘删除（已自动移出全文检索）；可从库内历史快照一键还原，或确认永久删除写入防复活墓碑。"}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  {vaultRootMissing && props.onGoToStorageSettings && (
                    <button
                      type="button"
                      className="sf-btn sf-btn-primary"
                      style={{ fontSize: 11.5, padding: "3px 9px" }}
                      onClick={() => props.onGoToStorageSettings?.()}
                    >
                      前往重绑目录 →
                    </button>
                  )}
                  <button
                    type="button"
                    className="sf-btn"
                    style={{ fontSize: 11.5, padding: "3px 9px" }}
                    disabled={reconciling}
                    onClick={() => void runVaultReconcile(true)}
                  >
                    {reconciling ? "扫描中…" : "重新对账"}
                  </button>
                  <button
                    type="button"
                    className="sf-btn"
                    style={{ fontSize: 11.5, padding: "3px 9px" }}
                    onClick={() => setShowReconcilePanel((v) => !v)}
                  >
                    {showReconcilePanel ? "收起详情" : "展开处理"}
                  </button>
                </div>
              </div>

              {showReconcilePanel && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  {vaultRootMissing && (
                    <div
                      style={{
                        padding: "8px 11px",
                        borderRadius: 8,
                        background: "var(--sf-surface)",
                        border: "1px solid var(--sf-danger-border)",
                        fontSize: 12,
                        color: "var(--sf-ink-2)",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <strong style={{ color: "var(--sf-danger)" }}>
                        整目录缺失提醒：请前往「设置 → 存储与语料 → 托管存储位置与磁盘自愈」重绑新目录
                      </strong>
                      {missingRootIssues.length > 0 ? (
                        missingRootIssues.map((iss) => (
                          <div key={iss.issueId} className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                            缺失目录：{iss.absPath}
                          </div>
                        ))
                      ) : (
                        <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                          当前托管路径：{reconcileData?.report.vaultRoot}
                        </div>
                      )}
                    </div>
                  )}

                  <MissingVaultDocsPanel
                    missingDocs={missingVaultDocs}
                    maxHeight={240}
                    cardTone="surface"
                    onError={setError}
                    onNotice={setNotice}
                    onChanged={async () => {
                      await Promise.all([refreshDocs(), runVaultReconcile(false)]);
                      props.onOverviewChanged?.();
                    }}
                  />
                </div>
              )}
            </div>
          )}

          <div className="sf-split">
          <aside
            className="sf-card"
            style={{
              padding: 10,
              display: "flex",
              flexDirection: "column",
              gap: 8,
              maxHeight: "calc(100vh - 150px)",
            }}
          >
            <input
              className="sf-input"
              placeholder="搜索文档标题或目录…"
              value={vaultFilter}
              onChange={(e) => setVaultFilter(e.target.value)}
            />

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                {vaultTree.folders.length} 目录 · {filteredVaultDocs.length} 篇
              </span>
              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                <button type="button" className="sf-btn" style={{ padding: "2px 7px", fontSize: 11 }} onClick={expandAllFolders}>
                  展开全部
                </button>
                <button type="button" className="sf-btn" style={{ padding: "2px 7px", fontSize: 11 }} onClick={collapseAllFolders}>
                  全部折叠
                </button>
              </div>
            </div>

            {categories.length > 0 && (
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className={`sf-btn ${categoryFilter === "all" ? "sf-btn-primary" : ""}`}
                  style={{ padding: "2px 7px", fontSize: 11 }}
                  onClick={() => setCategoryFilter("all")}
                >
                  全部分类
                </button>
                {categories.map(([cat, cnt]) => (
                  <button
                    key={cat}
                    type="button"
                    className={`sf-btn ${categoryFilter === cat ? "sf-btn-primary" : ""}`}
                    style={{ padding: "2px 7px", fontSize: 11 }}
                    onClick={() => setCategoryFilter(cat)}
                  >
                    {cat} ({cnt})
                  </button>
                ))}
              </div>
            )}

            <div className="sf-pane-scroll" style={{ flex: 1 }}>
              {docsQuery.isLoading && docsQuery.data === null ? (
                <div style={{ padding: 12, fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在读取知识库目录…</div>
              ) : filteredVaultDocs.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12.5, color: "var(--sf-ink-3)" }}>没有匹配的知识库文档</div>
              ) : (
                renderFolderTree(vaultTree, 0)
              )}
            </div>
          </aside>

          {docDetail ? (
            <section
              className="sf-card sf-pane-scroll"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 12,
                minWidth: 0,
                maxHeight: "calc(100vh - 150px)",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <h3 style={{ margin: 0, fontSize: 17 }}>{docDetail.title}</h3>
                    <Badge tone={docDetail.aiVisible ? "ok" : "warn"}>
                      {docDetail.aiVisible ? "AI 可见" : "仅自己可见"}
                    </Badge>
                    {docDetail.category && <Badge tone="accent">{docDetail.category}</Badge>}
                    <Badge tone="neutral">v{docDetail.currentVersion}</Badge>
                  </div>
                  <div className="sf-mono" style={{ color: "var(--sf-ink-3)", marginTop: 2, fontSize: 11.5 }}>
                    {docDetail.relPath}
                  </div>
                  {docDetail.analysisSummary && (
                    <div style={{ fontSize: 12, color: "var(--sf-ink-2)", marginTop: 4 }}>
                      摘要：{docDetail.analysisSummary}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                  <button type="button" className="sf-btn" onClick={() => void handleToggleDocPrivacy(docDetail)}>
                    {docDetail.aiVisible ? "对 AI 隐藏" : "对 AI 开放"}
                  </button>
                  <button
                    type="button"
                    className="sf-btn"
                    onClick={() => props.onInspectProvenance("vault_doc", docDetail.docId)}
                  >
                    两跳溯源
                  </button>
                </div>
              </div>

              {props.extensions?.DocumentEditorSlot ? (
                props.extensions.DocumentEditorSlot({ doc: docDetail })
              ) : (
                <pre className="sf-pre" style={{ maxHeight: 430 }}>{docDetail.body || "（空文档）"}</pre>
              )}

              {(docDetail.outgoingLinks.length > 0 || docDetail.backlinks.length > 0) && (
                <div className="sf-grid-2">
                  <div style={{ fontSize: 12.5 }}>
                    <strong>引用链接 ({docDetail.outgoingLinks.length})</strong>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6 }}>
                      {docDetail.outgoingLinks.slice(0, 14).map((l) => (
                        <button
                          key={l.linkId}
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 11.5 }}
                          disabled={!l.resolvedDocId}
                          onClick={() => l.resolvedDocId && openVaultDoc(l.resolvedDocId)}
                        >
                          [[{l.targetRaw}]] {l.resolution !== "resolved" ? `（${l.resolution === "missing" ? "缺失" : "歧义"}）` : ""}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div style={{ fontSize: 12.5 }}>
                    <strong>被引用 / 反向链接 ({docDetail.backlinks.length})</strong>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6 }}>
                      {docDetail.backlinks.map((b) => (
                        <button
                          key={`${b.fromDocId}:${b.lineNo}`}
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 11.5 }}
                          onClick={() => openVaultDoc(b.fromDocId, b.fromRelPath)}
                        >
                          ← {b.fromTitle}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <div className="sf-card" style={{ color: "var(--sf-ink-3)" }}>
              请从左侧目录树中选择一篇知识库文档阅读。
            </div>
          )}
          </div>
        </div>
      )}

      {/* ── SubTab 2: Structured Memories ── */}
      {subTab === "memories" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
              共展示最近 {memories.length} 条活跃记忆；点击「对 AI 隐藏」转为「仅自己可见」后，AI 检索与上下文注入会自动跳过。
            </span>
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => setCreatingMem((v) => !v)}>
              {creatingMem ? "取消" : "+ 记录新记忆"}
            </button>
          </div>

          {creatingMem && (
            <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                <input className="sf-input" style={{ flex: 2, minWidth: 200 }} placeholder="记忆标题" value={memTitle} onChange={(e) => setMemTitle(e.target.value)} />
                <SfSelect
                  ariaLabel="记忆类型"
                  value={memKind}
                  options={MEM_KIND_OPTIONS}
                  onChange={setMemKind}
                  style={{ minWidth: 130 }}
                />
                <input className="sf-input" style={{ width: 195 }} placeholder="归属范围（留空默认全局）" value={memScopeId} onChange={(e) => setMemScopeId(e.target.value)} />
              </div>
              <textarea className="sf-textarea" rows={4} placeholder="记忆正文（支持 Markdown）" value={memBody} onChange={(e) => setMemBody(e.target.value)} />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                  <input type="checkbox" checked={memAiVisible} onChange={(e) => setMemAiVisible(e.target.checked)} />
                  允许 AI 在工作时检索与注入
                </label>
                <button type="button" className="sf-btn sf-btn-primary" disabled={!memTitle.trim() || !memBody.trim()} onClick={() => void handleCreateMemory()}>
                  写入记忆库
                </button>
              </div>
            </div>
          )}

          <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: "calc(100vh - 210px)" }}>
            {visibleMemories.map((m) => (
              <div key={m.entryId} className="sf-card" style={{ padding: "11px 14px", display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                    <Badge tone="accent">{MEMORY_KIND_ZH[m.kind] ?? m.kind}</Badge>
                    <Badge tone="neutral">{m.scopeDisplayName}</Badge>
                    <Badge tone={m.aiVisible ? "ok" : "warn"}>{m.aiVisible ? "AI 可见" : "仅自己可见"}</Badge>
                    <strong style={{ fontSize: 13.5, wordBreak: "break-word" }}>{m.title}</strong>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button type="button" className="sf-btn" onClick={() => void handleToggleMemoryPrivacy(m)}>
                      {m.aiVisible ? "对 AI 隐藏" : "对 AI 开放"}
                    </button>
                    <button type="button" className="sf-btn" onClick={() => props.onInspectProvenance("memory", m.entryId)}>
                      两跳溯源
                    </button>
                  </div>
                </div>
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", whiteSpace: "pre-wrap" }}>
                  {m.body.length > 260 ? `${m.body.slice(0, 260)}…` : m.body}
                </div>
              </div>
            ))}
            {!memoriesExpanded && memories.length > MEMORY_PAGE_SIZE && (
              <button
                type="button"
                className="sf-btn"
                style={{ alignSelf: "center", fontSize: 12 }}
                onClick={() => setMemoriesExpanded(true)}
              >
                展开全部（剩余 {memories.length - MEMORY_PAGE_SIZE} 条）
              </button>
            )}
            {memoriesExpanded && memories.length > MEMORY_PAGE_SIZE && (
              <button
                type="button"
                className="sf-btn"
                style={{ alignSelf: "center", fontSize: 12 }}
                onClick={() => setMemoriesExpanded(false)}
              >
                收起至前 {MEMORY_PAGE_SIZE} 条
              </button>
            )}
          </div>
        </div>
      )}

      {/* ── SubTab 2.5: Dual-Brain Configurable Depth Knowledge Graph ─────────
          Mounted on first visit and then kept alive: re-entering the graph must
          not re-download 156KB nor recompute the deterministic layout. */}
      {graphVisited && (
        <div style={{ display: subTab === "graph" ? "block" : "none" }}>
          <DualBrainGraphTab
            onOpenProvenance={props.onInspectProvenance}
            onError={setError}
            onNotice={setNotice}
            onOverviewChanged={props.onOverviewChanged}
          />
        </div>
      )}

      {/* ── SubTab 3: AI Batch Ingestion & Rollback ───────────────────────── */}
      {subTab === "ingest" && (
        <div className="sf-grid-2">
          <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <strong style={{ fontSize: 14.5 }}>录入外部 / 飞书文档到个人知识库</strong>
            <span style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
              直接原子落盘为本地标准 Markdown 文件，并生成支持一键整批撤回的导入记录。
            </span>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <SfSelect
                ariaLabel="录入来源类型"
                value={batchSourceKind}
                options={BATCH_SOURCE_OPTIONS}
                onChange={setBatchSourceKind}
                style={{ minWidth: 145 }}
              />
              <input className="sf-input" style={{ flex: 1 }} placeholder="批次说明（如 12月产品纪要）" value={batchLabel} onChange={(e) => setBatchLabel(e.target.value)} />
            </div>
            <input className="sf-input sf-mono" placeholder="知识库相对路径（如 inbox/产品纪要.md）" value={batchFilePath} onChange={(e) => setBatchFilePath(e.target.value)} />
            <textarea className="sf-textarea" rows={8} placeholder="粘贴飞书或 Markdown 原文（支持 [[双向链接]] 与文档属性）…" value={batchContent} onChange={(e) => setBatchContent(e.target.value)} />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
                <input type="checkbox" checked={batchAiVisible} onChange={(e) => setBatchAiVisible(e.target.checked)} />
                录入后允许 AI 检索学习
              </label>
              <button type="button" className="sf-btn sf-btn-primary" disabled={!batchFilePath.trim() || !batchContent.trim()} onClick={() => void handleIngestBatch()}>
                原子落盘录入
              </button>
            </div>
          </section>

          <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <strong style={{ fontSize: 14.5 }}>录入批次记录与一键回滚 ({batches.length})</strong>
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 390 }}>
              {batches.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>尚无批量录入记录。</div>
              ) : (
                batches.map((b) => (
                  <div key={b.batchId} style={{ padding: "10px 12px", borderRadius: 8, background: "var(--sf-surface-subtle)", border: "1px solid var(--sf-border)", display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <strong>{b.sourceLabel}</strong>
                        <Badge tone={b.status === "committed" ? "ok" : "neutral"}>
                          {b.status === "committed" ? "已提交" : "已回滚"}
                        </Badge>
                      </div>
                      {b.status === "committed" && (
                        <button type="button" className="sf-btn" onClick={() => void handleRollbackBatch(b.batchId)}>
                          整批回滚
                        </button>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                      共 {b.files.length} 个文件 · {formatIso(b.createdAt, "datetime")}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}

      {/* ── SubTab 4: Broken Links Audit ──────────────────────────────────── */}
      {subTab === "broken_links" && (
        <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <strong style={{ fontSize: 14.5 }}>知识库断链与歧义链接巡检 ({brokenLinks.length})</strong>
            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>点击即可定位到源文档并展开所在目录</span>
          </div>
          {brokenLinks.length === 0 ? (
            <div style={{ color: "var(--sf-ok)", fontSize: 13 }}>当前知识库零断链！</div>
          ) : (
            <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: "calc(100vh - 230px)" }}>
              {brokenLinks.map((bl) => (
                <div
                  key={bl.linkId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 11px",
                    borderRadius: 8,
                    background: "var(--sf-surface-subtle)",
                    border: "1px solid var(--sf-border)",
                  }}
                >
                  <div style={{ fontSize: 12.5, minWidth: 0, flex: 1 }}>
                    <Badge tone={bl.resolution === "missing" ? "warn" : "danger"}>
                      {bl.resolution === "missing" ? "缺失目标" : "多目标歧义"}
                    </Badge>{" "}
                    <span className="sf-mono">[[{bl.targetRaw}]]</span>
                    <span style={{ color: "var(--sf-ink-3)", marginLeft: 8 }}>
                      位于 {bl.docRelPath} 第 {bl.lineNo} 行
                    </span>
                  </div>
                  <button
                    type="button"
                    className="sf-btn"
                    onClick={() => {
                      openVaultDoc(bl.docId, bl.docRelPath);
                      setSubTab("vault");
                    }}
                  >
                    打开源文档
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
