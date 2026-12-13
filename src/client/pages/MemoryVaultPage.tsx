/**
 * SuperFish v2.3 `记忆与知识` (Human + AI Shared Second Brain) Console Page.
 *
 * v2.3 Hardening Upgrades:
 *  - Request-sequence race protection on `loadDocDetail` so slow responses never overwrite current doc.
 *  - Zero silent error swallowing across privacy toggles, batch rollback, and doc detail loads.
 *  - ARIA `role="tablist"` / `role="tab"` on sub-tabs, natural Chinese scope placeholder.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  superfishApi,
  type MemoryEntryDto,
  type StorageReconcileOverviewDto,
  type VaultBrokenLinkDto,
  type VaultDocDetailDto,
  type VaultDocSummaryDto,
  type VaultImportBatchDto,
  type VaultMissingDocDto,
} from "../api.ts";
import { Badge, ErrorBanner } from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { MEMORY_KIND_ZH } from "../i18n-labels.ts";

type SubTab = "memories" | "vault" | "ingest" | "broken_links";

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
    node.folders.sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true }));
    node.docs.sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN", { numeric: true }));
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

const MEM_KIND_OPTIONS: readonly SfSelectOption[] = [
  { value: "fact", label: "事实" },
  { value: "rule", label: "长期规则" },
  { value: "lesson", label: "实战教训" },
  { value: "procedure", label: "标准流程" },
  { value: "preference", label: "个人偏好" },
];

const BATCH_SOURCE_OPTIONS: readonly SfSelectOption<"feishu" | "markdown" | "ai_ingest">[] = [
  { value: "feishu", label: "飞书文档" },
  { value: "markdown", label: "外部 Markdown" },
  { value: "ai_ingest", label: "AI 整理录入" },
];

export function MemoryVaultPage(props: {
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOpenSearch: () => void;
  readonly onOverviewChanged?: () => void;
  readonly extensions?: VaultExtensionSlots;
}): ReactNode {
  const [subTab, setSubTab] = useState<SubTab>("vault");
  const [memories, setMemories] = useState<readonly MemoryEntryDto[]>([]);
  const [vaultDocs, setVaultDocs] = useState<readonly VaultDocSummaryDto[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [docDetail, setDocDetail] = useState<VaultDocDetailDto | null>(null);
  const [brokenLinks, setBrokenLinks] = useState<readonly VaultBrokenLinkDto[]>([]);
  const [batches, setBatches] = useState<readonly VaultImportBatchDto[]>([]);
  const [vaultFilter, setVaultFilter] = useState<string>("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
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
  const [reconcileBusyId, setReconcileBusyId] = useState<string | null>(null);
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<string | null>(null);

  const docReqSeqRef = useRef<number>(0);

  const runVaultReconcile = useCallback(async (showFeedback: boolean) => {
    setReconciling(true);
    const res = await superfishApi.reconcileStorage();
    setReconciling(false);
    if (!res.ok) {
      if (showFeedback) {
        setError({ code: res.code, message: `磁盘对账失败：${res.message}` });
      }
      return;
    }
    setReconcileData(res.data);
    const missingCount = res.data.missingVaultDocs.length;
    const rootMissing =
      !res.data.report.vaultRootPresent
      || res.data.report.issues.some((i) => i.code === "vault_root_missing");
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

  const loadData = useCallback(async () => {
    const [mRes, vRes, blRes, btRes] = await Promise.all([
      fetchSuperfish<readonly MemoryEntryDto[]>("/memories?limit=120"),
      fetchSuperfish<readonly VaultDocSummaryDto[]>("/vault/docs?limit=1000"),
      fetchSuperfish<readonly VaultBrokenLinkDto[]>("/vault/broken-links"),
      fetchSuperfish<readonly VaultImportBatchDto[]>("/vault/batches"),
    ]);
    if (!vRes.ok) {
      setError({ code: vRes.code, message: vRes.message });
      return;
    }
    const partialErr = !mRes.ok ? mRes : !blRes.ok ? blRes : !btRes.ok ? btRes : null;
    setError(partialErr ? { code: partialErr.code, message: partialErr.message } : null);
    if (mRes.ok) setMemories(mRes.data);
    setVaultDocs(vRes.data);
    if (blRes.ok) setBrokenLinks(blRes.data);
    if (btRes.ok) setBatches(btRes.data);
    setSelectedDocId((prev) => {
      if (prev && vRes.data.some((d) => d.docId === prev)) return prev;
      const rootDoc = vRes.data.find((d) => !d.relPath.includes("/")) ?? vRes.data[0];
      return rootDoc?.docId ?? "";
    });
  }, []);

  const loadDocDetail = useCallback(async (docId: string) => {
    const mySeq = ++docReqSeqRef.current;
    if (!docId) {
      setDocDetail(null);
      return;
    }
    const res = await fetchSuperfish<VaultDocDetailDto>(`/vault/docs/${encodeURIComponent(docId)}`);
    if (mySeq !== docReqSeqRef.current) return;
    if (!res.ok) {
      setError({ code: res.code, message: `文档正文加载失败：${res.message}` });
      return;
    }
    setDocDetail(res.data);
  }, []);

  useEffect(() => {
    void loadData();
    void runVaultReconcile(false);
  }, [loadData, runVaultReconcile]);

  useEffect(() => {
    if (selectedDocId) void loadDocDetail(selectedDocId);
    else setDocDetail(null);
  }, [selectedDocId, loadDocDetail]);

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
    const q = vaultFilter.trim().toLowerCase();
    return vaultDocs.filter((d) => {
      if (categoryFilter !== "all" && (d.category ?? "") !== categoryFilter) return false;
      if (!q) return true;
      return d.title.toLowerCase().includes(q) || d.relPath.toLowerCase().includes(q);
    });
  }, [vaultDocs, vaultFilter, categoryFilter]);

  const vaultTree = useMemo(() => buildVaultTree(filteredVaultDocs), [filteredVaultDocs]);

  const isSearching = vaultFilter.trim().length > 0 || categoryFilter !== "all";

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
    const res = await fetchSuperfish<{ readonly entry: MemoryEntryDto }>("/memories", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeKind: "project",
        scopeId: memScopeId.trim() || "default",
        kind: memKind,
        title: memTitle.trim(),
        body: memBody.trim(),
        aiVisible: memAiVisible,
      }),
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setCreatingMem(false);
    setMemTitle("");
    setMemBody("");
    setNotice(`已记录记忆「${res.data.entry.title}」`);
    await loadData();
    props.onOverviewChanged?.();
  };

  const handleToggleMemoryPrivacy = async (m: MemoryEntryDto): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<MemoryEntryDto>(
      `/memories/${encodeURIComponent(m.entryId)}/visibility`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ aiVisible: !m.aiVisible }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `切换记忆可见性失败：${res.message}` });
      return;
    }
    setNotice(`记忆「${m.title}」已设为「${!m.aiVisible ? "AI 可见" : "仅自己可见"}」`);
    await loadData();
  };

  const handleToggleDocPrivacy = async (doc: VaultDocDetailDto): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultDocDetailDto>(
      `/vault/docs/${encodeURIComponent(doc.docId)}/visibility`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ aiVisible: !doc.aiVisible }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `切换文档可见性失败：${res.message}` });
      return;
    }
    setDocDetail(res.data);
    setNotice(`文档「${doc.title}」已设为「${res.data.aiVisible ? "AI 可见" : "仅自己可见"}」`);
    await loadData();
  };

  const handleIngestBatch = async (): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultImportBatchDto>("/vault/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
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
    });
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setBatchLabel("");
    setBatchContent("");
    setNotice(`已原子落盘写入个人知识库（${res.data.files.length} 个标准 Markdown 文件），支持随时整批回滚`);
    await loadData();
    props.onOverviewChanged?.();
  };

  const handleRollbackBatch = async (batchId: string): Promise<void> => {
    setError(null);
    const res = await fetchSuperfish<VaultImportBatchDto>(
      `/vault/batches/${encodeURIComponent(batchId)}/rollback`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "owner_console_rollback" }),
      },
    );
    if (!res.ok) {
      setError({ code: res.code, message: `整批回滚失败：${res.message}` });
      return;
    }
    setNotice("已整批回滚，对应磁盘 Markdown 文件与索引已撤回");
    await loadData();
    props.onOverviewChanged?.();
  };

  const handleRestoreMissingDoc = async (doc: VaultMissingDocDto): Promise<void> => {
    setReconcileBusyId(`restore:${doc.docId}`);
    setError(null);
    const res = await superfishApi.restoreMissingVaultDoc(doc.docId);
    setReconcileBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `从快照还原「${doc.title}」失败：${res.message}` });
      return;
    }
    setConfirmDeleteDocId(null);
    setNotice(`已从历史快照 v${res.data.restoredVersion} 一键还原「${doc.title}」至磁盘（${res.data.relPath}），全文索引已恢复。`);
    await Promise.all([loadData(), runVaultReconcile(false)]);
    props.onOverviewChanged?.();
  };

  const handleConfirmDeleteMissingDoc = async (doc: VaultMissingDocDto): Promise<void> => {
    setReconcileBusyId(`delete:${doc.docId}`);
    setError(null);
    const res = await superfishApi.confirmDeleteMissingVaultDoc(doc.docId, "owner_confirmed_delete");
    setReconcileBusyId(null);
    setConfirmDeleteDocId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `确认永久删除「${doc.title}」失败：${res.message}` });
      return;
    }
    setNotice(`已确认永久删除「${doc.title}」（${res.data.relPath}）并登记防复活墓碑。`);
    await Promise.all([loadData(), runVaultReconcile(false)]);
    props.onOverviewChanged?.();
  };

  const missingVaultDocs = reconcileData?.missingVaultDocs ?? [];
  const missingRootIssues = useMemo(
    () => (reconcileData?.report.issues ?? []).filter((i) => i.code === "vault_root_missing"),
    [reconcileData?.report.issues],
  );
  const vaultRootMissing =
    Boolean(reconcileData && !reconcileData.report.vaultRootPresent) || missingRootIssues.length > 0;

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
                  <svg
                    width={12}
                    height={12}
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                    style={{
                      flexShrink: 0,
                      color: "var(--sf-ink-3)",
                      transform: isOpen ? "rotate(90deg)" : "none",
                      transition: "transform 110ms ease",
                    }}
                  >
                    <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  <svg width={14} height={14} viewBox="0 0 20 20" fill="none" aria-hidden="true" style={{ flexShrink: 0, color: "var(--sf-accent)" }}>
                    <path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.4l1.8 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
                  </svg>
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
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadData()} />}
      {notice && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: 8,
            background: "var(--sf-ok-soft)",
            border: "1px solid var(--sf-ok-border)",
            color: "var(--sf-ok)",
            fontSize: 12.5,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>关闭</button>
        </div>
      )}

      {/* Top sub-tabs + instant Cmd+K launcher */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div className="sf-tabs" role="tablist" aria-label="记忆与知识子视图">
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "vault"} onClick={() => setSubTab("vault")}>
            个人知识库 ({vaultDocs.length})
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "memories"} onClick={() => setSubTab("memories")}>
            记忆条目 ({memories.length})
          </button>
          <button type="button" role="tab" className="sf-tab" aria-selected={subTab === "ingest"} onClick={() => setSubTab("ingest")}>
            批量录入 ({batches.length})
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

                  {missingVaultDocs.length > 0 && (
                    <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240 }}>
                      {missingVaultDocs.map((doc) => {
                        const isRestoring = reconcileBusyId === `restore:${doc.docId}`;
                        const isDeleting = reconcileBusyId === `delete:${doc.docId}`;
                        const isConfirming = confirmDeleteDocId === doc.docId;
                        return (
                          <div
                            key={doc.docId}
                            style={{
                              padding: "8px 11px",
                              borderRadius: 8,
                              background: "var(--sf-surface)",
                              border: "1px solid var(--sf-border)",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: 10,
                              flexWrap: "wrap",
                            }}
                          >
                            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                <strong style={{ fontSize: 13 }}>{doc.title}</strong>
                                <Badge tone="neutral">v{doc.currentVersion}</Badge>
                                <Badge tone={doc.hasSnapshot ? "ok" : "warn"}>
                                  {doc.hasSnapshot ? "有历史快照可还原" : "无快照"}
                                </Badge>
                              </div>
                              <div className="sf-mono" style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                                {doc.relPath}
                                {doc.missingSince ? ` · 首次检测缺失：${doc.missingSince.slice(0, 19).replace("T", " ")}` : ""}
                              </div>
                            </div>

                            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flexShrink: 0 }}>
                              <button
                                type="button"
                                className="sf-btn sf-btn-primary"
                                style={{ fontSize: 12 }}
                                disabled={!doc.hasSnapshot || isRestoring || isDeleting}
                                onClick={() => void handleRestoreMissingDoc(doc)}
                              >
                                {isRestoring ? "还原中…" : "从快照一键还原"}
                              </button>
                              {isConfirming ? (
                                <>
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-danger"
                                    style={{ fontSize: 12 }}
                                    disabled={isDeleting}
                                    onClick={() => void handleConfirmDeleteMissingDoc(doc)}
                                  >
                                    {isDeleting ? "删除中…" : "确认写入墓碑并永久删除"}
                                  </button>
                                  <button
                                    type="button"
                                    className="sf-btn"
                                    style={{ fontSize: 12 }}
                                    disabled={isDeleting}
                                    onClick={() => setConfirmDeleteDocId(null)}
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="sf-btn"
                                  style={{ fontSize: 12 }}
                                  disabled={isRestoring || isDeleting}
                                  onClick={() => setConfirmDeleteDocId(doc.docId)}
                                >
                                  确认永久删除（防复活）
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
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
              {filteredVaultDocs.length === 0 ? (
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
            {memories.map((m) => (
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
          </div>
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
                      共 {b.files.length} 个文件 · {b.createdAt.slice(0, 19).replace("T", " ")}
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
