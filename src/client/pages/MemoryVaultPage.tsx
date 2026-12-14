/**
 * SuperFish v2.4 `记忆与知识` — 主脑双脑认知中枢（1040×780 满屏光学工作台）.
 *
 * 单页四视角装载（`.sf-deck-shell` + 顶部 `.sf-glass.sf-deck-bar`）：
 *   - `双脑图谱`   左右半脑可调深度认知图谱（复用 `DualBrainGraphTab`）
 *   - `个人知识库` 340px 电子目录树 + 光学文档阅读台（默认首开）
 *   - `共享记忆`   310px 记忆检索队列 + 聚焦记忆全文面板
 *   - `断链与入库` 断链巡检 + 入库批次账本（二步确认整批回滚）
 *
 * 关键硬化（v2.6.0 合流后）：
 *   - 切换文档即以 `docId` 为 `key` 强制重挂阅读台，且 SWR 换键瞬间 `data` 归零，
 *     彻底消除旧版「切换文档后右栏仍残留上一篇正文」的竞态缺陷。
 *   - 进页 / 切视角**绝不自动跑磁盘对账**：对账只在人点「盘面对账」时以 `force` 触发，
 *     消灭首屏 542ms 的 `existsSync/statSync` 扫盘阻塞。
 *   - `vaultRootMissing` 严格只认 `report.issues` 里真实的 `vault_root_missing` 条目：
 *     `vaultRootPresent === false` 在新初始化的 profile 上只代表「还没建」，永不报警。
 *   - 真缺失时提供「前往重绑目录 →」直达「设置 → 存储与语料」。
 *   - 数据层走 `useSwrSuperfish` 分资源 SWR 车道 + `isActive` 保活门控，页面隐藏时零请求。
 *   - `Intl.Collator` 提到模块级、知识库过滤走 `useDeferredValue`、记忆卡片分段渲染、
 *     双脑图谱首访挂载后保活——1000+ 文档树与 156KB 图谱均不再卡手。
 *   - 缺失文档自愈、新建共享记忆、批量录入全部收敛为居中 `SfGlassModal`，不再占满半屏。
 *   - 全站零原生下拉框、零 CSS 混色函数、零对勾与叉号字形（图标统一走 `Icons.tsx`）。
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
import {
  Badge,
  CoordTag,
  ErrorBanner,
  NoticeBanner,
  SfConfirmAction,
  SfGlassModal,
  StatusDot,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { MissingVaultDocsPanel } from "../components/managed-storage/MissingVaultDocsPanel.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH } from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { DualBrainGraphTab } from "./memory/graph/DualBrainGraphTab.tsx";

type CortexView = "graph" | "vault" | "memories" | "ops";
type BatchSourceKind = "feishu" | "markdown" | "ai_ingest";
type MemVisibilityFilter = "all" | "ai" | "human";

interface ApiFailure {
  readonly code: string;
  readonly message: string;
}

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

/** Transparent multi-level catalog tree builder (Chinese-numeral aware ordering). */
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
    getOrCreateFolder(dirPath).docs.push(doc);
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

/** Every ancestor folder of one document, top-down (`a`, `a/b`, `a/b/c`). */
function ancestorFolderPaths(relPath: string): string[] {
  const parts = relPath.replace(/\\/g, "/").replace(/^\/+/, "").split("/");
  const res: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    res.push(parts.slice(0, i + 1).join("/"));
  }
  return res;
}

const MEM_KIND_SELECT_ORDER = ["rule", "lesson", "procedure", "preference", "fact"] as const;

const MEM_KIND_OPTIONS: readonly SfSelectOption[] = MEM_KIND_SELECT_ORDER.map((value) => ({
  value,
  label: MEMORY_KIND_LONG_ZH[value] ?? value,
}));

const MEM_KIND_FILTER_ORDER: readonly string[] = [
  "rule",
  "lesson",
  "procedure",
  "preference",
  "fact",
  "episode",
  "identity",
  "artifact",
];

const BATCH_SOURCE_OPTIONS: readonly SfSelectOption<BatchSourceKind>[] = [
  { value: "feishu", label: "飞书文档", hint: "粘贴飞书原文" },
  { value: "markdown", label: "外部 Markdown", hint: "本地已有稿件" },
  { value: "ai_ingest", label: "AI 整理录入", hint: "AI 结构化产出" },
];

const MEMORY_STATUS_ZH: Readonly<Record<string, string>> = {
  active: "生效中",
  superseded: "已被取代",
  archived: "已归档",
  draft: "草案",
  rejected: "已拒绝",
};

const LINK_RESOLUTION_ZH: Readonly<Record<string, string>> = {
  resolved: "已解析",
  missing: "缺失",
  ambiguous: "歧义",
};

const DEFAULT_INGEST_PATH = "inbox/飞书笔记.md";

function formatConfidence(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const pct = value <= 1 ? Math.round(value * 100) : Math.round(value);
  return `${Math.max(0, Math.min(100, pct))}%`;
}

/** `targetRaw` 可能已自带 `[[ ]]`（真实解析结果），避免渲染成四重方括号。 */
function wikilink(raw: string): string {
  const clean = raw.trim();
  return clean.startsWith("[[") ? clean : `[[${clean}]]`;
}

export function MemoryVaultPage(props: {
  /** Keep-alive gate: a hidden page issues zero requests. */
  readonly isActive?: boolean;
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOpenSearch: () => void;
  readonly onNavigateTab?: (tab: "projects" | "memory" | "bots" | "evolution" | "settings") => void;
  /** One-click jump to 「设置 → 存储与语料」 for a missing vault root. */
  readonly onGoToStorageSettings?: () => void;
  readonly onOverviewChanged?: () => void;
  readonly extensions?: VaultExtensionSlots;
}): ReactNode {
  const {
    onInspectProvenance,
    onOpenSearch,
    onNavigateTab,
    onGoToStorageSettings,
    onOverviewChanged,
    extensions,
  } = props;
  const isActive = props.isActive !== false;

  const [view, setView] = useState<CortexView>("vault");
  const [reconcile, setReconcile] = useState<StorageReconcileOverviewDto | null>(null);
  const [reconciling, setReconciling] = useState<boolean>(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Personal knowledge base (electronic catalog tree + optical reader)
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [vaultQuery, setVaultQuery] = useState<string>("");
  // Typing must never rebuild a 1000-document tree on the keystroke itself.
  const deferredVaultQuery = useDeferredValue(vaultQuery);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());

  // Shared memories (retrieval queue + focused entry)
  const [memQuery, setMemQuery] = useState<string>("");
  const [memKindFilter, setMemKindFilter] = useState<string>("all");
  const [memVisibility, setMemVisibility] = useState<MemVisibilityFilter>("all");
  const [selectedMemoryId, setSelectedMemoryId] = useState<string>("");
  const [memoriesExpanded, setMemoriesExpanded] = useState<boolean>(false);

  /** The dual-brain SVG canvas is heavy: mount on first visit, then keep it alive. */
  const [graphVisited, setGraphVisited] = useState<boolean>(false);

  // Ops ledger
  const [rollingBackBatchId, setRollingBackBatchId] = useState<string | null>(null);

  // Centered optical modals
  const [newMemoryOpen, setNewMemoryOpen] = useState<boolean>(false);
  const [ingestOpen, setIngestOpen] = useState<boolean>(false);
  const [healOpen, setHealOpen] = useState<boolean>(false);
  const [formError, setFormError] = useState<ApiFailure | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // New memory form
  const [memTitle, setMemTitle] = useState<string>("");
  const [memBody, setMemBody] = useState<string>("");
  const [memScopeId, setMemScopeId] = useState<string>("");
  const [memKind, setMemKind] = useState<string>("rule");
  const [memAiVisible, setMemAiVisible] = useState<boolean>(true);

  // Batch ingestion form
  const [batchLabel, setBatchLabel] = useState<string>("");
  const [batchSourceKind, setBatchSourceKind] = useState<BatchSourceKind>("feishu");
  const [batchFilePath, setBatchFilePath] = useState<string>(DEFAULT_INGEST_PATH);
  const [batchContent, setBatchContent] = useState<string>("");
  const [batchAiVisible, setBatchAiVisible] = useState<boolean>(true);

  // ── Per-resource SWR lanes ────────────────────────────────────────────────
  // First paint touches exactly ONE endpoint (`/vault/docs?limit=1000`); the
  // other lanes load on demand and then live in the module cache, so a revisit
  // is a 0ms hit instead of another 108KB round trip.
  const docsQuery = useSwrSuperfish<readonly VaultDocSummaryDto[]>("/vault/docs?limit=1000", {
    enabled: isActive,
    staleTimeMs: 30_000,
  });
  const memoriesQuery = useSwrSuperfish<readonly MemoryEntryDto[]>("/memories?limit=120", {
    enabled: isActive && view === "memories",
    staleTimeMs: 30_000,
  });
  const brokenLinksQuery = useSwrSuperfish<readonly VaultBrokenLinkDto[]>("/vault/broken-links", {
    enabled: isActive && view === "ops",
    staleTimeMs: 30_000,
  });
  const batchesQuery = useSwrSuperfish<readonly VaultImportBatchDto[]>("/vault/batches", {
    enabled: isActive && view === "ops",
    staleTimeMs: 20_000,
  });
  const docQuery = useSwrSuperfish<VaultDocDetailDto>(
    selectedDocId ? `/vault/docs/${encodeURIComponent(selectedDocId)}` : "",
    { enabled: isActive && view === "vault" && selectedDocId.length > 0, staleTimeMs: 30_000 },
  );

  const vaultDocs = docsQuery.data ?? EMPTY_VAULT_DOCS;
  const memories = memoriesQuery.data ?? EMPTY_MEMORIES;
  const brokenLinks = brokenLinksQuery.data ?? EMPTY_BROKEN_LINKS;
  const batches = batchesQuery.data ?? EMPTY_BATCHES;

  /**
   * The reader body rides on the selected doc's SWR key: a `path` change makes
   * `data` null for that frame, so the previous document's text never lingers.
   */
  const docDetail = docQuery.data;
  const docLoading = selectedDocId.length > 0 && docQuery.isLoading && docQuery.error === null;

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
  const runVaultReconcile = useCallback(async (showFeedback: boolean): Promise<void> => {
    setReconciling(true);
    const res = await superfishApi.reconcileStorage(true);
    setReconciling(false);
    if (!res.ok) {
      if (showFeedback) {
        setError({ code: res.code, message: `盘面对账失败：${res.message}` });
      }
      return;
    }
    setReconcile(res.data);
    if (!showFeedback) return;
    const missingCount = res.data.missingVaultDocs.length;
    const rootMissing = res.data.report.issues.some((i) => i.code === "vault_root_missing");
    setNotice(
      rootMissing
        ? "盘面对账完成：知识库托管目录在磁盘上不存在，请前往「设置 → 存储与语料」重绑目录，库内历史快照不会丢失。"
        : missingCount > 0
          ? `盘面对账完成：检测到 ${missingCount} 篇知识库文档在磁盘缺失，可展开处理一键还原或确认永久删除。`
          : "盘面对账完成：个人知识库全部文档与磁盘一致。",
    );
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
    if (view === "graph") setGraphVisited(true);
  }, [view]);

  // A failed doc read must never be swallowed: the reader would look empty and
  // the owner would think the document is gone.
  useEffect(() => {
    const failure = docQuery.error;
    if (!failure) return;
    setError({ code: failure.code, message: `文档正文加载失败：${failure.message}` });
  }, [docQuery.error]);

  // 选中文档时自动展开其全部祖先目录，让目录树与右侧阅读台始终同步。
  useEffect(() => {
    if (!selectedDocId) return;
    const relPath = vaultDocs.find((d) => d.docId === selectedDocId)?.relPath;
    if (!relPath) return;
    const ancestors = ancestorFolderPaths(relPath);
    if (ancestors.length === 0) return;
    setExpandedFolders((prev) => {
      if (ancestors.every((a) => prev.has(a))) return prev;
      const next = new Set(prev);
      for (const a of ancestors) next.add(a);
      return next;
    });
  }, [selectedDocId, vaultDocs]);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const doc of vaultDocs) {
      const cat = doc.category?.trim();
      if (cat) counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-Hans-CN"));
  }, [vaultDocs]);

  const filteredVaultDocs = useMemo(() => {
    const q = deferredVaultQuery.trim().toLowerCase();
    return vaultDocs.filter((doc) => {
      if (categoryFilter !== "all" && (doc.category ?? "") !== categoryFilter) return false;
      if (!q) return true;
      return doc.title.toLowerCase().includes(q)
        || doc.relPath.toLowerCase().includes(q)
        || (doc.category ?? "").toLowerCase().includes(q);
    });
  }, [vaultDocs, deferredVaultQuery, categoryFilter]);

  const vaultTree = useMemo(() => buildVaultTree(filteredVaultDocs), [filteredVaultDocs]);
  const isVaultFiltering = deferredVaultQuery.trim().length > 0 || categoryFilter !== "all";

  const memKindChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of memories) counts.set(m.kind, (counts.get(m.kind) ?? 0) + 1);
    const ordered = MEM_KIND_FILTER_ORDER.filter((k) => counts.has(k));
    const extras = [...counts.keys()]
      .filter((k) => !MEM_KIND_FILTER_ORDER.includes(k))
      .sort((a, b) => a.localeCompare(b));
    return [...ordered, ...extras].map((k) => [k, counts.get(k) ?? 0] as const);
  }, [memories]);

  const filteredMemories = useMemo(() => {
    const q = memQuery.trim().toLowerCase();
    return memories.filter((m) => {
      if (memKindFilter !== "all" && m.kind !== memKindFilter) return false;
      if (memVisibility === "ai" && !m.aiVisible) return false;
      if (memVisibility === "human" && m.aiVisible) return false;
      if (!q) return true;
      return m.title.toLowerCase().includes(q)
        || m.body.toLowerCase().includes(q)
        || m.tags.some((tag) => tag.toLowerCase().includes(q));
    });
  }, [memories, memQuery, memKindFilter, memVisibility]);

  const focusMemory = useMemo(
    () => filteredMemories.find((m) => m.entryId === selectedMemoryId) ?? filteredMemories[0] ?? null,
    [filteredMemories, selectedMemoryId],
  );
  const focusSupersedes = focusMemory?.supersedesEntryId ?? null;

  /** 120 memory cards is a lot of DOM: render one page of them, expand on demand. */
  const visibleMemories = useMemo(
    () => (memoriesExpanded ? filteredMemories : filteredMemories.slice(0, MEMORY_PAGE_SIZE)),
    [filteredMemories, memoriesExpanded],
  );

  const missingVaultDocs = reconcile?.missingVaultDocs ?? [];
  /**
   * STRICTLY the presence of a real `vault_root_missing` issue. `vaultRootPresent
   * === false` alone means "not created yet" on a new profile — never an alarm.
   */
  const missingRootIssues = useMemo(
    () => (reconcile?.report.issues ?? []).filter((i) => i.code === "vault_root_missing"),
    [reconcile?.report.issues],
  );
  const vaultRootMissing = missingRootIssues.length > 0;
  const showHealBanner = missingVaultDocs.length > 0 || vaultRootMissing;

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

  /** Focus one document and reveal every ancestor folder of it. */
  const openVaultDoc = useCallback(
    (docId: string, relPath?: string): void => {
      if (!docId) return;
      const target = relPath ?? vaultDocs.find((d) => d.docId === docId)?.relPath ?? "";
      setSelectedDocId(docId);
      const ancestors = target ? ancestorFolderPaths(target) : [];
      if (ancestors.length === 0) return;
      setExpandedFolders((prev) => {
        const next = new Set(prev);
        for (const a of ancestors) next.add(a);
        return next;
      });
    },
    [vaultDocs],
  );

  /** Jump from the ops ledger / a backlink into the reader with filters reset. */
  const jumpToVaultDoc = (docId: string, relPath?: string): void => {
    setVaultQuery("");
    setCategoryFilter("all");
    openVaultDoc(docId, relPath);
    setView("vault");
  };

  const openNewMemory = (): void => {
    setFormError(null);
    setNewMemoryOpen(true);
  };

  const openIngest = (): void => {
    setFormError(null);
    setIngestOpen(true);
  };

  const handleCreateMemory = async (): Promise<void> => {
    setFormError(null);
    setSubmitting(true);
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
    setSubmitting(false);
    if (!res.ok) {
      setFormError({ code: res.code, message: `写入记忆失败：${res.message}` });
      return;
    }
    setNewMemoryOpen(false);
    setMemTitle("");
    setMemBody("");
    setSelectedMemoryId(res.data.entry.entryId);
    setView("memories");
    setNotice(`已记录共享记忆「${res.data.entry.title}」`);
    await Promise.all([refreshMemories(), refreshDocs()]);
    onOverviewChanged?.();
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
    setNotice(`记忆「${m.title}」已设为「${res.data.aiVisible ? "AI 可见" : "仅人类可见"}」`);
    await refreshMemories();
    onOverviewChanged?.();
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
    setNotice(`文档「${doc.title}」已设为「${res.data.aiVisible ? "AI 可见" : "仅人类可见"}」`);
    await refreshDocs();
    onOverviewChanged?.();
  };

  const handleIngestBatch = async (): Promise<void> => {
    setFormError(null);
    setSubmitting(true);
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
    setSubmitting(false);
    if (!res.ok) {
      setFormError({ code: res.code, message: `批量录入失败：${res.message}` });
      return;
    }
    setIngestOpen(false);
    setBatchLabel("");
    setBatchContent("");
    setNotice(
      `已原子落盘录入 ${res.data.files.length} 个标准 Markdown 文件，登记入库批次「${res.data.sourceLabel}」，支持随时整批回滚。`,
    );
    await Promise.all([refreshBatches(), refreshDocs()]);
    onOverviewChanged?.();
  };

  const handleRollbackBatch = async (batchId: string): Promise<void> => {
    setError(null);
    setRollingBackBatchId(batchId);
    const res = await fetchSuperfish<VaultImportBatchDto>(
      `/vault/batches/${encodeURIComponent(batchId)}/rollback`,
      jsonRequestInit({ reason: "owner_console_rollback" }),
    );
    setRollingBackBatchId(null);
    if (!res.ok) {
      setError({ code: res.code, message: `整批回滚失败：${res.message}` });
      return;
    }
    setNotice("已整批回滚：对应磁盘 Markdown 文件与全文索引均已撤回。");
    await Promise.all([refreshBatches(), refreshDocs()]);
    onOverviewChanged?.();
  };

  const renderVaultTree = (node: VaultFolderNode, depth: number): ReactNode => (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {node.folders.map((folder) => {
        const isOpen = isVaultFiltering || expandedFolders.has(folder.path);
        return (
          <div key={folder.path} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <button
              type="button"
              className="sf-queue-row"
              aria-expanded={isOpen}
              title={folder.path}
              onClick={() => toggleFolder(folder.path)}
              style={{
                padding: `4px 8px 4px ${4 + depth * 12}px`,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <ChevronRightIcon rotated={isOpen} size={11} />
              <FolderIcon size={12} />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: 12,
                  fontWeight: 600,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {folder.name}
              </span>
              <span className="sf-num" style={{ fontSize: 10.5, color: "var(--sf-ink-3)", flexShrink: 0 }}>
                {folder.totalDocs}
              </span>
            </button>
            {isOpen ? renderVaultTree(folder, depth + 1) : null}
          </div>
        );
      })}

      {node.docs.map((doc) => {
        const active = doc.docId === selectedDocId;
        return (
          <button
            key={doc.docId}
            type="button"
            className="sf-queue-row"
            data-active={active ? "true" : "false"}
            title={doc.relPath}
            onClick={() => setSelectedDocId(doc.docId)}
            style={{
              padding: `4px 8px 4px ${16 + depth * 12}px`,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
            }}
          >
            <span
              style={{
                minWidth: 0,
                fontSize: 12,
                fontWeight: active ? 600 : 450,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {doc.title}
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {doc.brokenLinkCount > 0 ? (
                <span className="sf-mono" style={{ fontSize: 10, color: "var(--sf-warn)" }}>
                  {doc.brokenLinkCount} 断链
                </span>
              ) : null}
              {doc.aiVisible ? null : <Badge tone="warn">私密</Badge>}
            </span>
          </button>
        );
      })}
    </div>
  );

  const renderDocLinks = (doc: VaultDocDetailDto): ReactNode => {
    const hasLinks = doc.outgoingLinks.length > 0 || doc.backlinks.length > 0;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span className="sf-tech-code">// LINK.TRAIL</span>
          <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
            出链 {doc.outgoingLinks.length} · 反链 {doc.backlinks.length}
          </span>
        </div>
        {hasLinks ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {doc.outgoingLinks.map((link) => (
              <button
                key={link.linkId}
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                disabled={!link.resolvedDocId}
                title={`第 ${link.lineNo} 行 · ${LINK_RESOLUTION_ZH[link.resolution] ?? link.resolution}`}
                onClick={() => {
                  if (link.resolvedDocId) openVaultDoc(link.resolvedDocId);
                }}
              >
                {wikilink(link.targetRaw)}
                {link.resolvedDocId ? "" : `（${LINK_RESOLUTION_ZH[link.resolution] ?? link.resolution}）`}
              </button>
            ))}
            {doc.backlinks.map((back) => (
              <button
                key={`${back.fromDocId}:${back.lineNo}`}
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                title={`${back.fromRelPath} 第 ${back.lineNo} 行`}
                onClick={() => openVaultDoc(back.fromDocId, back.fromRelPath)}
              >
                ← {back.fromTitle}
              </button>
            ))}
          </div>
        ) : (
          <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>本篇文档暂无双向链接。</span>
        )}
      </div>
    );
  };

  const renderDocReader = (doc: VaultDocDetailDto): ReactNode => (
    <>
      <div className="sf-tech-head" style={{ flexShrink: 0, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
          <span className="sf-tech-code">// DOC.SPECTRUM</span>
          <strong style={{ fontSize: 13.5, fontWeight: 650, letterSpacing: "-0.012em" }}>{doc.title}</strong>
          <Badge tone="neutral">v{doc.currentVersion}</Badge>
          {doc.category ? <Badge tone="accent">{doc.category}</Badge> : null}
          <Badge tone={doc.aiVisible ? "ok" : "warn"}>{doc.aiVisible ? "AI 可见" : "仅人类可见"}</Badge>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="sf-btn sf-btn-soft sf-btn-sm"
            onClick={() => void handleToggleDocPrivacy(doc)}
          >
            {doc.aiVisible ? "对 AI 隐藏" : "对 AI 开放"}
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={() => onInspectProvenance("vault_doc", doc.docId)}
          >
            两跳溯源
          </button>
        </div>
      </div>

      <div className="sf-deck-scroll sf-pane-scroll" style={{ display: "flex", flexDirection: "column" }}>
        <div className="sf-section-band" style={{ flexShrink: 0 }}>
          <div
            className="sf-mono"
            style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}
          >
            {doc.relPath}
          </div>
          {doc.analysisSummary ? (
            <div style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>摘要：{doc.analysisSummary}</div>
          ) : null}
        </div>
        <div style={{ padding: "10px 14px", minWidth: 0 }}>
          {extensions?.DocumentEditorSlot ? (
            extensions.DocumentEditorSlot({ doc })
          ) : (
            <pre className="sf-pre" style={{ margin: 0 }}>
              {doc.body || "（空文档）"}
            </pre>
          )}
        </div>
      </div>

      <div
        className="sf-section-band"
        style={{
          flexShrink: 0,
          borderTop: "1px solid var(--sf-hairline)",
          borderBottom: 0,
          maxHeight: 172,
          overflowY: "auto",
        }}
      >
        {renderDocLinks(doc)}
      </div>
    </>
  );

  const renderMemoryFocus = (m: MemoryEntryDto): ReactNode => (
    <>
      <div className="sf-tech-head" style={{ flexShrink: 0, flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap", minWidth: 0, flex: 1 }}>
          <span className="sf-tech-code">// MEM.ENTRY</span>
          <strong style={{ fontSize: 13.5, fontWeight: 650, letterSpacing: "-0.012em" }}>{m.title}</strong>
          <Badge tone="accent">{MEMORY_KIND_ZH[m.kind] ?? m.kind}</Badge>
          <Badge tone="neutral">{m.scopeDisplayName}</Badge>
          <Badge tone={m.status === "active" ? "ok" : "neutral"}>
            {MEMORY_STATUS_ZH[m.status] ?? m.status}
          </Badge>
          <Badge tone="neutral">置信度 {formatConfidence(m.confidence)}</Badge>
          <Badge tone={m.aiVisible ? "ok" : "warn"}>{m.aiVisible ? "AI 可见" : "仅人类可见"}</Badge>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="sf-btn sf-btn-soft sf-btn-sm"
            onClick={() => void handleToggleMemoryPrivacy(m)}
          >
            {m.aiVisible ? "对 AI 隐藏" : "对 AI 开放"}
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={() => onInspectProvenance("memory", m.entryId)}
          >
            两跳溯源
          </button>
        </div>
      </div>

      <div className="sf-deck-scroll sf-pane-scroll">
        <div className="sf-section-band">
          <span className="sf-tech-code">// BODY</span>
          <div
            style={{
              fontSize: 12.5,
              lineHeight: 1.75,
              color: "var(--sf-ink-2)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
            }}
          >
            {m.body || "（空正文）"}
          </div>
        </div>

        <div className="sf-section-band">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span className="sf-tech-code">// TAGS</span>
            <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
              {m.tags.length} 个标签
            </span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {m.tags.length === 0 ? (
              <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>未打标签</span>
            ) : (
              m.tags.map((tag) => (
                <Badge key={tag} tone="neutral">
                  #{tag}
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className="sf-section-band">
          <span className="sf-tech-code">// SUPERSEDES</span>
          {focusSupersedes ? (
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              style={{ alignSelf: "flex-start" }}
              title="查看被本记忆取代的旧记忆（两跳溯源）"
              onClick={() => onInspectProvenance("memory", focusSupersedes)}
            >
              取代旧记忆 {focusSupersedes}
            </button>
          ) : (
            <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>本记忆未取代任何旧记忆。</span>
          )}
        </div>
      </div>

      <div
        className="sf-section-band"
        style={{ flexShrink: 0, borderTop: "1px solid var(--sf-hairline)", borderBottom: 0 }}
      >
        <div style={{ display: "flex", gap: 14, flexWrap: "wrap", fontSize: 11.5, color: "var(--sf-ink-2)" }}>
          <span>使用 {m.utility.uses}</span>
          <span>成功 {m.utility.successes}</span>
          <span>失败 {m.utility.failures}</span>
          <span>连续失败 {m.utility.failureStreak}</span>
          <span>召回 {m.accessCount}</span>
        </div>
        <div className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
          创建 {formatIso(m.createdAt, "datetime")} · 更新 {formatIso(m.updatedAt, "datetime")}
        </div>
      </div>
    </>
  );

  return (
    <div className="sf-deck-shell">
      {/* ── 顶部光学栏 ───────────────────────────────────────────────────── */}
      <header className="sf-glass sf-deck-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0, flexWrap: "wrap" }}>
          <CoordTag tone="accent">MEM·CORTEX</CoordTag>
          <div className="sf-tabs" role="tablist" aria-label="记忆与知识视角">
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={view === "graph"}
              onClick={() => setView("graph")}
            >
              双脑图谱
            </button>
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={view === "vault"}
              onClick={() => setView("vault")}
            >
              个人知识库
              {docsQuery.data ? (
                <span className="sf-mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
                  {vaultDocs.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={view === "memories"}
              onClick={() => setView("memories")}
            >
              共享记忆
              {memoriesQuery.data ? (
                <span className="sf-mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
                  {memories.length}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              className="sf-tab"
              aria-selected={view === "ops"}
              onClick={() => setView("ops")}
              title={brokenLinks.length > 0 ? `${brokenLinks.length} 处断链待排查` : "当前零断链"}
            >
              断链与入库
              {brokenLinksQuery.data ? (
                <span className="sf-mono" style={{ fontSize: 10.5, opacity: 0.75 }}>
                  {brokenLinks.length}
                </span>
              ) : null}
              {brokenLinks.length > 0 ? <StatusDot tone="warn" /> : null}
            </button>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            flexShrink: 0,
            marginLeft: "auto",
            flexWrap: "wrap",
          }}
        >
          {onNavigateTab ? (
            <>
              <button
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                title="前往职能库与 BOT 工作台"
                onClick={() => onNavigateTab("bots")}
              >
                职能库 ↗
              </button>
              <button
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                title="前往进化分诊台"
                onClick={() => onNavigateTab("evolution")}
              >
                进化分诊 ↗
              </button>
            </>
          ) : null}
          <button type="button" className="sf-btn sf-btn-sm" onClick={openIngest} title="批量录入外部文档到个人知识库">
            批量录入
          </button>
          <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={openNewMemory}>
            + 新建记忆
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            disabled={reconciling}
            onClick={() => void runVaultReconcile(true)}
            title="核对知识库文档与本地磁盘，发现缺失文档并提供自愈处理"
          >
            {reconciling ? "对账中…" : "盘面对账"}
          </button>
          <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={onOpenSearch} title="联合检索（⌘K / Ctrl+K）">
            联合检索 ⌘K
          </button>
        </div>
      </header>

      {error ? (
        <div style={{ flexShrink: 0 }}>
          <ErrorBanner
            code={error.code}
            message={error.message}
            onRetry={() => {
              void refreshDocs();
              if (view === "memories") void refreshMemories();
              if (view === "ops") {
                void refreshBrokenLinks();
                void refreshBatches();
              }
            }}
          />
        </div>
      ) : null}
      {notice ? (
        <div style={{ flexShrink: 0 }}>
          <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />
        </div>
      ) : null}

      {/* ── 缺失文档自愈横幅（单行，详情收敛进居中弹窗） ─────────────────── */}
      {showHealBanner ? (
        <div
          className="sf-alert-strip"
          data-tone="warn"
          role="status"
          style={{
            flexShrink: 0,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
            <StatusDot tone="warn" />
            <strong style={{ fontSize: 12.5 }}>
              {vaultRootMissing
                ? "知识库托管目录在磁盘上不存在"
                : `检测到 ${missingVaultDocs.length} 篇知识库文档已从磁盘缺失`}
            </strong>
            <span style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>
              {vaultRootMissing
                ? "库内历史快照不会丢失，请先重绑目录。"
                : "已自动移出全文检索，可从库内历史快照还原或确认永久删除。"}
            </span>
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {vaultRootMissing && onGoToStorageSettings ? (
              <button
                type="button"
                className="sf-btn sf-btn-primary sf-btn-sm"
                onClick={() => onGoToStorageSettings?.()}
              >
                前往重绑目录 →
              </button>
            ) : null}
            <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={() => setHealOpen(true)}>
              展开处理
            </button>
          </span>
        </div>
      ) : null}

      {/* ── 视图一：个人知识库（340px 电子目录树 + 光学阅读台） ─────────────── */}
      {view === "vault" ? (
        <section
          className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--wide"
          aria-label="个人知识库光学阅读台"
        >
          <aside className="sf-deck-col">
            <div className="sf-tech-head" style={{ flexShrink: 0, flexWrap: "wrap", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span className="sf-tech-code">// VAULT.INDEX</span>
                <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                  {vaultTree.folders.length} 目录 · {filteredVaultDocs.length} 篇
                </span>
              </div>
              <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  style={{ fontSize: 10.5, padding: "1px 7px" }}
                  onClick={expandAllFolders}
                >
                  全展开
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  style={{ fontSize: 10.5, padding: "1px 7px" }}
                  onClick={collapseAllFolders}
                >
                  全收起
                </button>
              </div>
            </div>

            <div
              style={{
                padding: "8px 10px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                flexShrink: 0,
                borderBottom: "1px solid var(--sf-hairline)",
              }}
            >
              <input
                className="sf-input"
                value={vaultQuery}
                onChange={(e) => setVaultQuery(e.target.value)}
                placeholder="搜索文档标题 / 目录 / 分类…"
                aria-label="搜索个人知识库文档"
                style={{ fontSize: 12 }}
              />
              <div className="sf-chip-bar" role="group" aria-label="知识库分类筛选">
                <button
                  type="button"
                  className="sf-chip"
                  data-active={categoryFilter === "all" ? "true" : "false"}
                  aria-pressed={categoryFilter === "all"}
                  onClick={() => setCategoryFilter("all")}
                >
                  全部
                </button>
                {categories.map(([cat, count]) => (
                  <button
                    key={cat}
                    type="button"
                    className="sf-chip"
                    data-active={categoryFilter === cat ? "true" : "false"}
                    aria-pressed={categoryFilter === cat}
                    onClick={() => setCategoryFilter(cat)}
                  >
                    {cat}
                    <span className="sf-num" style={{ fontSize: 10, opacity: 0.7 }}>
                      {count}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            <div
              className="sf-code-tree"
              role="tree"
              aria-label="知识库目录树"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                border: 0,
                borderRadius: 0,
                padding: "6px 8px",
                gap: 2,
              }}
            >
              {docsQuery.isLoading ? (
                <span style={{ padding: "8px 4px", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                  正在读取知识库目录…
                </span>
              ) : filteredVaultDocs.length === 0 ? (
                <span style={{ padding: "8px 4px", fontSize: 11.5, color: "var(--sf-ink-3)" }}>
                  没有匹配的知识库文档
                </span>
              ) : (
                renderVaultTree(vaultTree, 0)
              )}
            </div>
          </aside>

          {/* `key` 绑 docId：选中变更即整棵阅读台重挂，旧正文物理上不可能残留。 */}
          <section className="sf-deck-col" aria-busy={docLoading} key={docDetail?.docId ?? "empty"}>
            {docLoading ? (
              <>
                <div className="sf-tech-head" style={{ flexShrink: 0 }}>
                  <span className="sf-tech-code">// DOC.SPECTRUM</span>
                  <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                    正在读取正文…
                  </span>
                </div>
                <div
                  className="sf-deck-scroll"
                  style={{ padding: "14px 16px", display: "flex", flexDirection: "column", gap: 9 }}
                >
                  <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    正在从知识库读取文档正文与双向链接…
                  </span>
                  {[92, 76, 84, 58].map((w) => (
                    <div key={w} className="sf-well" style={{ height: 11, width: `${w}%`, opacity: 0.5 }} />
                  ))}
                </div>
              </>
            ) : docDetail ? (
              renderDocReader(docDetail)
            ) : (
              <>
                <div className="sf-tech-head" style={{ flexShrink: 0 }}>
                  <span className="sf-tech-code">// DOC.SPECTRUM</span>
                  <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                    未选中文档
                  </span>
                </div>
                <div className="sf-deck-scroll" style={{ padding: "14px 16px" }}>
                  <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    请从左侧电子目录树中选择一篇知识库文档阅读。
                  </span>
                </div>
              </>
            )}
          </section>
        </section>
      ) : null}

      {/* ── 视图二：双脑认知图谱（满高仪器台） ─────────────────────────────
          首访即挂载，之后用 `display` 保活：切走再回来既不重新下载 156KB 图谱，
          也不重算确定性布局，更不会把滚动手感丢掉。 */}
      {graphVisited ? (
        <section
          className="sf-glass sf-optic-stage"
          aria-label="双脑认知图谱"
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            display: view === "graph" ? "flex" : "none",
            flexDirection: "column",
          }}
        >
          <DualBrainGraphTab
            onOpenProvenance={onInspectProvenance}
            onError={setError}
            onNotice={setNotice}
            onOverviewChanged={onOverviewChanged}
          />
        </section>
      ) : null}

      {/* ── 视图三：共享记忆（310px 检索队列 + 聚焦全文面板） ─────────────── */}
      {view === "memories" ? (
        <section className="sf-glass sf-optic-stage sf-deck-grid" aria-label="共享记忆检索与聚焦台">
          <aside className="sf-deck-col">
            <div className="sf-tech-head" style={{ flexShrink: 0, flexWrap: "wrap", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span className="sf-tech-code">// MEM.INDEX</span>
                <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                  {filteredMemories.length} / {memories.length} 条
                </span>
              </div>
              <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={openNewMemory}>
                + 新建
              </button>
            </div>

            <div
              style={{
                padding: "8px 10px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                flexShrink: 0,
                borderBottom: "1px solid var(--sf-hairline)",
              }}
            >
              <input
                className="sf-input"
                value={memQuery}
                onChange={(e) => setMemQuery(e.target.value)}
                placeholder="检索标题 / 正文 / 标签…"
                aria-label="检索共享记忆"
                style={{ fontSize: 12 }}
              />
              <div className="sf-chip-bar" role="group" aria-label="记忆类型筛选">
                <button
                  type="button"
                  className="sf-chip"
                  data-active={memKindFilter === "all" ? "true" : "false"}
                  aria-pressed={memKindFilter === "all"}
                  onClick={() => setMemKindFilter("all")}
                >
                  全部
                </button>
                {memKindChips.map(([kind, count]) => (
                  <button
                    key={kind}
                    type="button"
                    className="sf-chip"
                    data-active={memKindFilter === kind ? "true" : "false"}
                    aria-pressed={memKindFilter === kind}
                    onClick={() => setMemKindFilter(kind)}
                  >
                    {MEMORY_KIND_ZH[kind] ?? kind}
                    <span className="sf-num" style={{ fontSize: 10, opacity: 0.7 }}>
                      {count}
                    </span>
                  </button>
                ))}
              </div>
              <div className="sf-chip-bar" role="group" aria-label="记忆可见性筛选">
                {(
                  [
                    ["all", "全部"],
                    ["ai", "AI 可见"],
                    ["human", "仅人类"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="sf-chip"
                    data-active={memVisibility === key ? "true" : "false"}
                    aria-pressed={memVisibility === key}
                    onClick={() => setMemVisibility(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="sf-deck-scroll">
              {memoriesQuery.isLoading ? (
                <div style={{ padding: 12, fontSize: 12, color: "var(--sf-ink-3)" }}>正在读取共享记忆…</div>
              ) : filteredMemories.length === 0 ? (
                <div style={{ padding: 12, fontSize: 12, color: "var(--sf-ink-3)" }}>没有匹配的记忆条目</div>
              ) : (
                visibleMemories.map((m) => (
                  <button
                    key={m.entryId}
                    type="button"
                    className="sf-queue-row"
                    data-active={focusMemory?.entryId === m.entryId ? "true" : "false"}
                    onClick={() => setSelectedMemoryId(m.entryId)}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 6,
                        minWidth: 0,
                      }}
                    >
                      <span
                        style={{
                          fontSize: 12.5,
                          fontWeight: 600,
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {m.title}
                      </span>
                      <Badge tone="accent">{MEMORY_KIND_ZH[m.kind] ?? m.kind}</Badge>
                    </div>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        flexWrap: "wrap",
                        fontSize: 10.5,
                        color: "var(--sf-ink-3)",
                      }}
                    >
                      <span className="sf-mono" style={{ fontSize: 10.5 }}>
                        {m.scopeDisplayName}
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <StatusDot tone={m.aiVisible ? "ok" : "warn"} />
                        {m.aiVisible ? "AI 可见" : "仅人类"}
                      </span>
                      <span className="sf-mono" style={{ fontSize: 10.5 }}>
                        召回 {m.accessCount}
                      </span>
                    </div>
                  </button>
                ))
              )}
              {!memoriesQuery.isLoading && filteredMemories.length > MEMORY_PAGE_SIZE ? (
                <div style={{ display: "flex", justifyContent: "center", padding: "6px 0" }}>
                  {memoriesExpanded ? (
                    <button
                      type="button"
                      className="sf-btn sf-btn-soft sf-btn-sm"
                      onClick={() => setMemoriesExpanded(false)}
                    >
                      收起至前 {MEMORY_PAGE_SIZE} 条
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="sf-btn sf-btn-soft sf-btn-sm"
                      onClick={() => setMemoriesExpanded(true)}
                    >
                      展开全部（剩余 {filteredMemories.length - MEMORY_PAGE_SIZE} 条）
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          </aside>

          <section className="sf-deck-col">
            {focusMemory ? (
              renderMemoryFocus(focusMemory)
            ) : (
              <>
                <div className="sf-tech-head" style={{ flexShrink: 0 }}>
                  <span className="sf-tech-code">// MEM.ENTRY</span>
                  <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                    未选中记忆
                  </span>
                </div>
                <div className="sf-deck-scroll" style={{ padding: "14px 16px" }}>
                  <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                    请从左侧记忆检索队列中选择一条记忆查看全文，或点击「+ 新建记忆」写入一条新记忆。
                  </span>
                </div>
              </>
            )}
          </section>
        </section>
      ) : null}

      {/* ── 视图四：断链与入库（断链巡检 + 入库批次账本） ─────────────────── */}
      {view === "ops" ? (
        <section
          className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--equal"
          aria-label="断链巡检与入库批次账本"
        >
          <aside className="sf-deck-col">
            <div className="sf-tech-head" style={{ flexShrink: 0 }}>
              <span className="sf-tech-code">// LINK.AUDIT</span>
              <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                {brokenLinksQuery.isLoading ? "巡检中…" : `${brokenLinks.length} 处断链`}
              </span>
            </div>
            <div className="sf-deck-scroll">
              {brokenLinksQuery.isLoading ? (
                <div style={{ padding: 14, fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在巡检双向链接…</div>
              ) : brokenLinks.length === 0 ? (
                <div style={{ padding: 14, fontSize: 12.5, color: "var(--sf-ok)" }}>
                  当前知识库零断链，所有 [[双向链接]] 均已解析。
                </div>
              ) : (
                brokenLinks.map((bl) => (
                  <div key={bl.linkId} className="sf-queue-row" style={{ cursor: "default", gap: 5 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <Badge tone={bl.resolution === "missing" ? "warn" : "danger"}>
                        {bl.resolution === "missing" ? "缺失目标" : "多目标歧义"}
                      </Badge>
                      <span className="sf-mono" style={{ fontSize: 11.5 }}>
                        {wikilink(bl.targetRaw)}
                      </span>
                    </div>
                    <div
                      className="sf-mono"
                      style={{ fontSize: 10.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}
                    >
                      {bl.docRelPath} 第 {bl.lineNo} 行
                    </div>
                    <div style={{ fontSize: 10.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}>
                      {bl.candidates.length > 0
                        ? `候选路径：${bl.candidates.join(" · ")}`
                        : "无候选路径，目标标题在知识库中唯一缺失"}
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end" }}>
                      <button
                        type="button"
                        className="sf-btn sf-btn-soft sf-btn-sm"
                        onClick={() => {
                          jumpToVaultDoc(bl.docId, bl.docRelPath);
                          setNotice(`已定位到「${bl.docTitle}」第 ${bl.lineNo} 行，并展开其所在目录。`);
                        }}
                      >
                        打开源文档
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </aside>

          <section className="sf-deck-col">
            <div className="sf-tech-head" style={{ flexShrink: 0 }}>
              <span className="sf-tech-code">// INGEST.LEDGER</span>
              <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" onClick={openIngest}>
                批量录入
              </button>
            </div>
            <div className="sf-deck-scroll">
              {batchesQuery.isLoading ? (
                <div style={{ padding: 14, fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在读取入库批次账本…</div>
              ) : batches.length === 0 ? (
                <div style={{ padding: 14, fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                  尚无入库批次记录。点击「批量录入」把飞书 / Markdown 原文原子落盘进个人知识库。
                </div>
              ) : (
                batches.map((b) => (
                  <div key={b.batchId} className="sf-section-band">
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", minWidth: 0 }}>
                        <strong style={{ fontSize: 12.5 }}>{b.sourceLabel}</strong>
                        <Badge tone={b.status === "committed" ? "ok" : "neutral"}>
                          {b.status === "committed" ? "已提交" : "已回滚"}
                        </Badge>
                        <span className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                          {b.files.length} 文件
                        </span>
                      </div>
                      {b.status === "committed" ? (
                        <SfConfirmAction
                          label="整批回滚"
                          confirmLabel="确认整批回滚"
                          cancelLabel="取消"
                          busyLabel="回滚中…"
                          busy={rollingBackBatchId === b.batchId}
                          disabled={rollingBackBatchId !== null && rollingBackBatchId !== b.batchId}
                          onConfirm={() => handleRollbackBatch(b.batchId)}
                        />
                      ) : null}
                    </div>
                    <div
                      className="sf-mono"
                      style={{ fontSize: 10.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}
                    >
                      {b.files.slice(0, 3).join(" · ")}
                      {b.files.length > 3 ? ` 等 ${b.files.length} 个` : ""}
                    </div>
                    <div className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                      提交 {formatIso(b.createdAt, "datetime")}
                      {b.rolledBackAt ? ` · 回滚 ${formatIso(b.rolledBackAt, "datetime")}` : ""}
                      {b.rollbackReason ? ` · 原因 ${b.rollbackReason}` : ""}
                    </div>
                  </div>
                ))
              )}
            </div>
          </section>
        </section>
      ) : null}

      {/* ── 居中弹窗一：新建共享记忆 ─────────────────────────────────────── */}
      <SfGlassModal
        open={newMemoryOpen}
        onClose={() => {
          if (!submitting) setNewMemoryOpen(false);
        }}
        title="新建共享记忆"
        coord="MEM·WRITE"
        subtitle="写入即对账：AI 可见的记忆会进入检索与工作注入"
        width={620}
        footer={
          <>
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              disabled={submitting}
              onClick={() => setNewMemoryOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              disabled={submitting || !memTitle.trim() || !memBody.trim()}
              onClick={() => void handleCreateMemory()}
            >
              {submitting ? "写入中…" : "写入记忆库"}
            </button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {formError ? <ErrorBanner code={formError.code} message={formError.message} /> : null}

          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>记忆标题</span>
            <input
              className="sf-input"
              value={memTitle}
              onChange={(e) => setMemTitle(e.target.value)}
              placeholder="一句话说清这条记忆是什么"
              style={{ fontSize: 12.5 }}
            />
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "180px minmax(0, 1fr)", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>记忆类型</span>
              <SfSelect ariaLabel="记忆类型" value={memKind} options={MEM_KIND_OPTIONS} onChange={setMemKind} />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>
                归属项目标识（留空归入 default）
              </span>
              <input
                className="sf-input sf-mono"
                value={memScopeId}
                onChange={(e) => setMemScopeId(e.target.value)}
                placeholder="留空归入 default"
                style={{ fontSize: 12 }}
              />
              <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
                填项目范围标识（scopeId）时归入该项目；完全留空则自动归入 default。
              </span>
            </label>
          </div>

          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>记忆正文</span>
            <textarea
              className="sf-textarea"
              rows={8}
              value={memBody}
              onChange={(e) => setMemBody(e.target.value)}
              placeholder="支持 Markdown。写清结论、依据与适用边界…"
              style={{ fontSize: 12.5, lineHeight: 1.7 }}
            />
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={memAiVisible}
              onChange={(e) => setMemAiVisible(e.target.checked)}
            />
            允许 AI 在工作时检索与注入
          </label>
        </div>
      </SfGlassModal>

      {/* ── 居中弹窗二：批量录入个人知识库 ───────────────────────────────── */}
      <SfGlassModal
        open={ingestOpen}
        onClose={() => {
          if (!submitting) setIngestOpen(false);
        }}
        title="批量录入个人知识库"
        coord="VAULT.INGEST"
        subtitle="原子落盘为本地标准 Markdown，登记可整批回滚的导入批次"
        width={660}
        footer={
          <>
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              disabled={submitting}
              onClick={() => setIngestOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              disabled={submitting || !batchFilePath.trim() || !batchContent.trim()}
              onClick={() => void handleIngestBatch()}
            >
              {submitting ? "落盘中…" : "原子落盘录入"}
            </button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {formError ? <ErrorBanner code={formError.code} message={formError.message} /> : null}

          <div style={{ display: "grid", gridTemplateColumns: "184px minmax(0, 1fr)", gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>录入来源</span>
              <SfSelect
                ariaLabel="录入来源"
                value={batchSourceKind}
                options={BATCH_SOURCE_OPTIONS}
                onChange={setBatchSourceKind}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>批次说明</span>
              <input
                className="sf-input"
                value={batchLabel}
                onChange={(e) => setBatchLabel(e.target.value)}
                placeholder="例如 12 月产品纪要"
                style={{ fontSize: 12.5 }}
              />
            </label>
          </div>

          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>知识库相对路径</span>
            <input
              className="sf-input sf-mono"
              value={batchFilePath}
              onChange={(e) => setBatchFilePath(e.target.value)}
              placeholder={DEFAULT_INGEST_PATH}
              style={{ fontSize: 12 }}
            />
            <span style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
              相对个人知识库根目录，例如 inbox/飞书笔记.md；已存在同名文件会被新版本覆盖。
            </span>
          </label>

          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11.5, fontWeight: 600, color: "var(--sf-ink-3)" }}>Markdown 正文</span>
            <textarea
              className="sf-textarea"
              rows={10}
              value={batchContent}
              onChange={(e) => setBatchContent(e.target.value)}
              placeholder="粘贴飞书或 Markdown 原文，支持 [[双向链接]] 与文档属性…"
              style={{ fontSize: 12.5, lineHeight: 1.7 }}
            />
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={batchAiVisible}
              onChange={(e) => setBatchAiVisible(e.target.checked)}
            />
            AI 可见（录入后允许检索与注入）
          </label>
        </div>
      </SfGlassModal>

      {/* ── 居中弹窗三：缺失文档自愈处理 ─────────────────────────────────── */}
      <SfGlassModal
        open={healOpen}
        onClose={() => setHealOpen(false)}
        title="缺失文档自愈处理"
        coord="STORAGE.HEAL"
        subtitle="从库内历史快照一键还原，或确认永久删除并写入防复活墓碑"
        width={760}
        footer={
          <>
            <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setHealOpen(false)}>
              关闭
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              disabled={reconciling}
              onClick={() => void runVaultReconcile(true)}
            >
              {reconciling ? "对账中…" : "重新盘面对账"}
            </button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {vaultRootMissing ? (
            <div className="sf-alert-strip" data-tone="danger" role="alert">
              <strong style={{ fontSize: 12.5 }}>知识库托管目录在磁盘上不存在</strong>
              <span style={{ fontSize: 12, color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
                当前绑定路径：
                <span className="sf-mono">{reconcile?.report.vaultRoot ?? "—"}</span>
                ；请前往「设置 → 存储与语料 → 托管存储位置与磁盘自愈」重绑新目录，库内历史快照不会丢失。
              </span>
              {missingRootIssues.length > 0 ? (
                <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {missingRootIssues.map((issue) => (
                    <span
                      key={issue.issueId}
                      className="sf-mono"
                      style={{ fontSize: 11.5, color: "var(--sf-ink-3)", wordBreak: "break-all" }}
                    >
                      缺失目录：{issue.absPath}
                    </span>
                  ))}
                </span>
              ) : null}
              {onGoToStorageSettings ? (
                <button
                  type="button"
                  className="sf-btn sf-btn-primary sf-btn-sm"
                  style={{ alignSelf: "flex-start" }}
                  onClick={() => onGoToStorageSettings?.()}
                >
                  前往重绑目录 →
                </button>
              ) : null}
            </div>
          ) : null}

          {reconcile ? (
            <div className="sf-mono" style={{ fontSize: 10.5, color: "var(--sf-ink-3)" }}>
              对账时刻 {formatIso(reconcile.report.checkedAt, "datetime")} · 缺失文档{" "}
              {reconcile.report.vaultMissingDocsCount} 篇 · 知识库根目录{" "}
              {vaultRootMissing ? "缺失" : "存在"}
            </div>
          ) : null}

          <MissingVaultDocsPanel
            missingDocs={missingVaultDocs}
            heading={`待自愈文档（${missingVaultDocs.length}）`}
            maxHeight={320}
            cardTone={vaultRootMissing ? "warn" : "surface"}
            onError={setError}
            onNotice={setNotice}
            onChanged={async () => {
              await Promise.all([refreshDocs(), runVaultReconcile(false)]);
              onOverviewChanged?.();
            }}
          />

          {missingVaultDocs.length === 0 && !vaultRootMissing ? (
            <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
              当前磁盘上没有缺失的知识库文档，无需自愈处理。
            </span>
          ) : null}
        </div>
      </SfGlassModal>
    </div>
  );
}
