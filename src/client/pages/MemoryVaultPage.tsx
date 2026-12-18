import { BusyLabel } from "../components/BusyLabel.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { useCallback, useRef, useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react";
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
  type VaultTrashEntryDto,
} from "../api.ts";
import { ChevronRightIcon, FolderIcon } from "../components/Icons.tsx";
import {
  Badge,
  ErrorBanner,
  SfGlassModal,
  StatusDot,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { MissingVaultDocsPanel } from "../components/managed-storage/MissingVaultDocsPanel.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import { MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH } from "../i18n-labels.ts";
import { formatIso } from "../utils/format.ts";
import { validateVaultRelPath } from "../../domain/vault-edit.ts";
import { DualBrainGraphTab } from "./memory/graph/DualBrainGraphTab.tsx";

import { Seascape } from "../components/Seascape.tsx";
import { AtlasIcon, Blank, IndexList, Pending, QueryField } from "./memory/AtlasUI.tsx";
import { DocumentReader, type DocumentReaderHandle } from "./memory/DocumentReader.tsx";
import { MemoryReader } from "./memory/MemoryReader.tsx";
import { VaultLedger } from "./memory/VaultLedger.tsx";
import { VaultTrashPanel } from "./memory/VaultTrashPanel.tsx";
import { atlasStyles } from "./memory/atlasStyles.ts";
import { CredentialLibrary } from "./projects/ProjectLibrary.tsx";

type CortexView = "graph" | "vault" | "memories" | "credentials" | "ops" | "trash";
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

const DEFAULT_INGEST_PATH = "inbox/飞书笔记.md";

export function MemoryVaultPage(props: {
  /** Keep-alive gate: a hidden page issues zero requests. */
  readonly isActive?: boolean;
  readonly requestedCredential?: string;
  readonly clearRequest?: (value: undefined) => void;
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

  const [docLine, setDocLine] = useState<number>();
  const [trail, setTrail] = useState<Array<{docId: string; line?: number}>>([]);
  const [recent, setRecent] = useState(false);
  const [focus, setFocus] = useState(false);
  const [savingPrivacy, setSavingPrivacy] = useState(false);
  const [view, setView] = useState<CortexView>("vault");
  const [reconcile, setReconcile] = useState<StorageReconcileOverviewDto | null>(null);
  const [reconciling, setReconciling] = useState<boolean>(false);
  const { notice, setNotice, error, setError } = useFeedback();

  // Personal knowledge base (electronic catalog tree + optical reader)
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const selectedId = useRef(selectedDocId);
  selectedId.current = selectedDocId;
  /** v3.1: imperative editor handle so navigation flushes pending autosave first. */
  const readerRef = useRef<DocumentReaderHandle | null>(null);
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

  // Drafts survive closing either dialog.
  const [newMemoryOpen, setNewMemoryOpen] = useState<boolean>(false);
  const [newDocOpen, setNewDocOpen] = useState<boolean>(false);
  const [ingestOpen, setIngestOpen] = useState<boolean>(false);
  const [healOpen, setHealOpen] = useState<boolean>(false);
  const [formError, setFormError] = useState<ApiFailure | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  // New vault document form (v3.1 real Markdown file)
  const [newDocPath, setNewDocPath] = useState<string>("");
  const [newDocContent, setNewDocContent] = useState<string>("");
  const [newDocAiVisible, setNewDocAiVisible] = useState<boolean>(true);
  const [newDocError, setNewDocError] = useState<ApiFailure | null>(null);
  const [newDocSubmitting, setNewDocSubmitting] = useState<boolean>(false);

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
  const trashQuery = useSwrSuperfish<readonly VaultTrashEntryDto[]>("/vault/trash", {
    enabled: isActive,
    staleTimeMs: 15_000,
  });
  const docQuery = useSwrSuperfish<VaultDocDetailDto>(
    selectedDocId ? `/vault/docs/${encodeURIComponent(selectedDocId)}` : "",
    { enabled: isActive && view === "vault" && selectedDocId.length > 0, staleTimeMs: 30_000 },
  );

  const vaultDocs = docsQuery.data ?? EMPTY_VAULT_DOCS;
  const memories = memoriesQuery.data ?? EMPTY_MEMORIES;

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
  const refreshTrash = trashQuery.refresh;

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
    if (!list) return;
    if (list.length === 0) { setSelectedDocId(""); return; }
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

  // v3.1: leaving the memory workspace (keep-alive hidden) flushes any pending autosave.
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    if (wasActiveRef.current && !isActive) void readerRef.current?.flush();
    wasActiveRef.current = isActive;
  }, [isActive]);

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
      if (categoryFilter !== "all" && (doc.category?.trim() ?? "") !== categoryFilter) return false;
      if (!q) return true;
      return doc.title.toLowerCase().includes(q)
        || doc.relPath.toLowerCase().includes(q)
        || (doc.category ?? "").toLowerCase().includes(q);
    });
  }, [vaultDocs, deferredVaultQuery, categoryFilter]);

  const vaultTree = useMemo(() => buildVaultTree(filteredVaultDocs), [filteredVaultDocs]);
  const isVaultFiltering = deferredVaultQuery.trim().length > 0 || categoryFilter !== "all";

  const recentDocs = useMemo(() => recent
    ? [...filteredVaultDocs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    : [], [recent, filteredVaultDocs]);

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

  /** Flush the active document editor; blocks navigation on conflict / save failure (v3.1). */
  const flushReader = useCallback(async (): Promise<boolean> => {
    const handle = readerRef.current;
    if (!handle) return true;
    const ok = await handle.flush();
    if (!ok) {
      setError({
        code: "VAULT_UNSAVED",
        message: "当前文档有未保存的修改或保存冲突，已阻止切换；请在编辑区处理（保存冲突时可重新加载或复制当前文本）。",
      });
    }
    return ok;
  }, [setError]);

  /** Focus one document and reveal every ancestor folder of it (state only, no flush). */
  const revealVaultDoc = useCallback(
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

  /** Focus one document after flushing pending edits (never loses an unsaved draft). */
  const openVaultDoc = useCallback(
    (docId: string, relPath?: string): void => {
      if (!docId) return;
      if (docId === selectedId.current) return;
      void (async () => {
        if (!(await flushReader())) return;
        revealVaultDoc(docId, relPath);
      })();
    },
    [flushReader, revealVaultDoc],
  );

  const jumpToVaultDoc = (docId: string, line?: number, back = false): void => {
    void (async () => {
      if (docId !== selectedId.current || line !== docLine) {
        if (!(await flushReader())) return;
      }
      if (!back && selectedDocId && view === "vault" && (docId !== selectedDocId || line !== docLine)) {
        setTrail((prev) => [...prev.slice(-39), {docId: selectedDocId, line: docLine}]);
      }
      setVaultQuery("");
      setCategoryFilter("all");
      setDocLine(line);
      revealVaultDoc(docId);
      setView("vault");
    })();
  };

  const openNewMemory = (): void => {
    setFormError(null);
    setNewMemoryOpen(true);
  };

  const openIngest = (): void => {
    setFormError(null);
    setIngestOpen(true);
  };

  // ── v3.1 Personal Knowledge Base: real-file create / edit / trash ─────────
  const openNewDoc = (): void => {
    setNewDocError(null);
    setNewDocOpen(true);
  };

  const handleCreateVaultDoc = async (): Promise<void> => {
    setNewDocError(null);
    const pathCheck = validateVaultRelPath(newDocPath.trim());
    if (!pathCheck.ok) {
      setNewDocError({
        code: pathCheck.code,
        message: pathCheck.message || "请填写合法的知识库相对路径，例如 notes/我的笔记.md",
      });
      return;
    }
    const relPath = pathCheck.relPath;
    if (!newDocContent.trim()) {
      setNewDocError({ code: "EMPTY_CONTENT", message: "初始内容不能为空" });
      return;
    }
    setNewDocSubmitting(true);
    try {
      if (!(await flushReader())) {
        setNewDocError({ code: "VAULT_UNSAVED", message: "当前文档有未保存修改或保存冲突，请先处理后再新建文档。" });
        return;
      }
      const res = await fetchSuperfish<VaultDocDetailDto>("/vault/docs", jsonRequestInit({
        relPath,
        content: newDocContent,
        aiVisible: newDocAiVisible,
      }));
      if (!res.ok) {
        setNewDocError({ code: res.code, message: `新建文档失败：${res.message}` });
        return;
      }
      setNewDocOpen(false);
      setNewDocPath("");
      setNewDocContent("");
      setNewDocAiVisible(true);
      setVaultQuery("");
      setCategoryFilter("all");
      setDocLine(undefined);
      setTrail([]);
      setNotice(`已新建知识库文档「${res.data.title}」（${res.data.relPath}），已写入真实 Markdown 文件。`);
      await refreshDocs();
      revealVaultDoc(res.data.docId, res.data.relPath);
      setView("vault");
      onOverviewChanged?.();
    } finally {
      setNewDocSubmitting(false);
    }
  };

  const handleDocUpdated = (next: VaultDocDetailDto): void => {
    docQuery.mutate(next);
    void refreshDocs();
    onOverviewChanged?.();
  };

  const handleTrashDoc = async (doc: VaultDocDetailDto): Promise<boolean> => {
    const res = await fetchSuperfish<VaultTrashEntryDto>(
      `/vault/docs/${encodeURIComponent(doc.docId)}/trash`,
      jsonRequestInit({ baseSha256: doc.contentSha256, reason: "owner_editor_delete" }),
    );
    if (!res.ok) {
      setError({ code: res.code, message: `移入回收站失败：${res.message}` });
      return false;
    }
    setNotice(
      `已移入回收站：「${res.data.title}」（${res.data.originalRelPath}），保留 ${res.data.versionCount} 个历史版本，可在回收站恢复。`,
    );
    setSelectedDocId("");
    setDocLine(undefined);
    setTrail([]);
    await Promise.all([refreshDocs(), refreshTrash()]);
    onOverviewChanged?.();
    return true;
  };

  const handleTrashRestored = async (doc: VaultDocDetailDto): Promise<void> => {
    setVaultQuery("");
    setCategoryFilter("all");
    setDocLine(undefined);
    setTrail([]);
    await Promise.all([refreshDocs(), refreshTrash()]);
    revealVaultDoc(doc.docId, doc.relPath);
    setView("vault");
    onOverviewChanged?.();
  };

  const handleTrashPurged = async (): Promise<void> => {
    await Promise.all([refreshTrash(), refreshDocs()]);
    onOverviewChanged?.();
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
    setMemQuery("");
    setMemVisibility("all");
    setMemKindFilter("all");
    setSelectedMemoryId(res.data.entry.entryId);
    setView("memories");
    setNotice(`已加入 AI 记忆库「${res.data.entry.title}」`);
    await Promise.all([refreshMemories(), refreshDocs()]);
    onOverviewChanged?.();
  };

  const changePrivacy = async (change: () => Promise<void>) => {
    if (savingPrivacy) return;
    setSavingPrivacy(true);
    try { await change(); }
    finally { setSavingPrivacy(false); }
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
    if (selectedId.current === doc.docId) docQuery.mutate(res.data);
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
        sourceLabel: batchLabel.trim() || BATCH_SOURCE_OPTIONS.find((s) => s.value === batchSourceKind)?.label || "知识库录入",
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
      `已录入 ${res.data.files.length} 个标准 Markdown 文件，登记入库批次「${res.data.sourceLabel}」，支持随时整批回滚。`,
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

  const docRow = (doc: VaultDocSummaryDto, depth: number) => (
    <button key={doc.docId} type="button" className="atlas-item" aria-current={doc.docId === selectedDocId}
      title={doc.relPath} style={{ paddingLeft: recent ? 10 : 23 + Math.min(6, depth) * 13 }}
      onClick={() => { setDocLine(undefined); setTrail([]); openVaultDoc(doc.docId, doc.relPath); }}>
      <AtlasIcon name="doc" size={15} />
      <span className="atlas-truncate">{doc.title}{recent && <small>{formatIso(doc.updatedAt, "minute")}</small>}</span>
      {doc.brokenLinkCount > 0 && <span className="atlas-issue">{doc.brokenLinkCount} 断链</span>}
      {!doc.aiVisible && <span title="仅人类可见" aria-label="仅人类可见"><AtlasIcon name="privacy" size={14} /></span>}
    </button>
  );

  const renderVaultTree = (node: VaultFolderNode, depth: number): ReactNode => (
    <>
      {node.folders.map((folder) => {
        const open = expandedFolders.has(folder.path);
        return (
          <div key={folder.path}>
            <button type="button" className="atlas-item atlas-folder" aria-expanded={open} title={folder.path}
              style={{ paddingLeft: 6 + Math.min(6, depth) * 13 }} onClick={() => toggleFolder(folder.path)}>
              <ChevronRightIcon rotated={open} />
              <FolderIcon size={17} />
              <strong className="atlas-truncate">{folder.name}</strong>
              <small>{folder.totalDocs}</small>
            </button>
            {open && renderVaultTree(folder, depth + 1)}
          </div>
        );
      })}
      {node.docs.map((doc) => docRow(doc, depth))}
    </>
  );

  const [credentialId, setCredentialId] = useState<string>();
  const { requestedCredential, clearRequest } = props;
  useEffect(() => {
    if (!isActive || !requestedCredential) return;
    let canceled = false;
    void flushReader().then(ok => {
      if (canceled) return;
      clearRequest?.(undefined);
      if (!ok) return;
      setFocus(false);
      setCredentialId(requestedCredential);
      setView("credentials");
    });
    return () => { canceled = true; };
  }, [isActive, requestedCredential, clearRequest, flushReader]);

  const switchView = (next: CortexView): void => {
    if (next === view) return;
    void (async () => {
      if (view === "vault" && next !== "vault") {
        if (!(await flushReader())) return;
      }
      setFocus(false);
      setCredentialId(undefined);
      setView(next);
    })();
  };
  const previous = trail.at(-1);
  const focusToggle = () => setFocus(!focus);
  const brokenCount = brokenLinksQuery.data?.length ?? vaultDocs.reduce((sum, d) => sum + d.brokenLinkCount, 0);
  const tabs = [
    ["vault", "个人知识库", docsQuery.data?.length],
    ["memories", "AI记忆库", memoriesQuery.data?.length],
    ["graph", "双脑图谱", undefined],
    ["credentials", "密码与凭证", undefined],
    ["ops", "断链与入库", brokenCount],
    ["trash", "回收站", trashQuery.data?.length],
  ] as const;
  const enrichedTitle = docsQuery.data
    ? `${vaultDocs.length} 篇文档 · ${categories.length} 个分类 · ${vaultDocs.filter((doc) => doc.aiVisible).length} 篇 AI 可见`
    : "查阅知识库、AI记忆库与它们之间的联系";

  return (
    <div className="sf-page sf-atlas">
      <style>{atlasStyles}</style>
      <Seascape zone="brain" title={view === "credentials" ? "密码与凭证" : "知识记忆"}
        subtitle={view === "credentials" ? "密钥由当前 Windows 用户加密保管。项目只保存引用。" : enrichedTitle} actions={view !== "credentials" &&
        <>
          <button type="button" className="sf-btn sf-btn-sm" onClick={openNewDoc}>
            <AtlasIcon name="doc" />新建文档
          </button>
          <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={openNewMemory}>
            <AtlasIcon name="add" />新建记忆
          </button>
          <button type="button" className="sf-btn sf-btn-sm" onClick={openIngest}>
            <AtlasIcon name="input" />批量录入
          </button>
        </>
      } />
      <div className="atlas-split atlas-nav">
        <div className="sf-tabs" role="tablist" aria-label="记忆与知识视角">
          {tabs.map(([id, label, count]) => (
            <button type="button" role="tab" key={id} aria-selected={view === id} className="sf-tab"
              onClick={() => switchView(id)}>
              <AtlasIcon name={id === "credentials" ? "privacy" : id} />{label}
              {id !== "graph" && id !== "credentials" && <span className={id === "ops" && count ? "atlas-issue" : "atlas-count"}>{count ?? "–"}</span>}
            </button>
          ))}
        </div>
        {view !== "credentials" && <div className="atlas-row">
          <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={onOpenSearch} title="联合检索">
            <AtlasIcon name="search" /> 联合检索
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={reconciling}
            onClick={() => void runVaultReconcile(true)} title="核对知识库与本地磁盘，处理缺失文档">
            <AtlasIcon name="disk" /> <BusyLabel busy={reconciling} pending="对账中…">盘面对账</BusyLabel>
          </button>
        </div>}
      </div>

      {!healOpen && error && <ErrorBanner {...error} retryLabel="重新读取" onDismiss={() => setError(null)} onRetry={() => {
        setError(null);
        void refreshDocs();
        if (view === "memories") void refreshMemories();
        if (view === "ops") { void refreshBrokenLinks(); void refreshBatches(); }
        if (view === "trash") void refreshTrash();
      }} />}
      {!healOpen && notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
      {view === "credentials" && isActive && <CredentialLibrary itemId={credentialId} />}
      {view !== "credentials" && showHealBanner && (
        <div className="atlas-split sf-alert-strip" data-tone="warn" role="status">
          <div>
            <strong>{vaultRootMissing ? "知识库托管目录在磁盘上不存在" : `${missingVaultDocs.length} 篇文档已从磁盘缺失`}</strong>
            <div>{vaultRootMissing ? "请先重绑目录，库内历史快照不会丢失。" : "已移出全文检索，可从历史快照还原或确认永久删除。"}</div>
          </div>
          <div className="atlas-row">
            {vaultRootMissing && onGoToStorageSettings && (
              <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={onGoToStorageSettings}>前往重绑目录 →</button>
            )}
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => setHealOpen(true)}>展开处理</button>
          </div>
        </div>
      )}
      {view === "vault" && (
        <section className="atlas-frame atlas-workbench" aria-label="个人知识库" data-focus={focus && !!docDetail}>
          <aside className="atlas-index">
            <div className="atlas-index-tools">
              <QueryField label="搜索标题、目录或分类" value={vaultQuery} onChange={setVaultQuery} />
              <div className="atlas-row">
                <div className="atlas-mode" role="group" aria-label="文档排序">
                  <button type="button" aria-pressed={!recent} onClick={() => setRecent(false)}>目录</button>
                  <button type="button" aria-pressed={recent} onClick={() => setRecent(true)}>最近更新</button>
                </div>
                <SfSelect ariaLabel="分类筛选" value={categoryFilter} onChange={setCategoryFilter}
                  style={{ flex: "1 1 90px", minWidth: 0 }}
                  options={[{value: "all", label: "全部分类"}, ...categories.map(([value, count]) => ({value, label: `${value} · ${count}`}))]} />
              </div>
              <div className="atlas-split atlas-meta">
                <span>{isVaultFiltering ? "匹配 " : recent ? "最近更新 " : `${vaultTree.folders.length} 目录 · `}{filteredVaultDocs.length} 篇</span>
                {isVaultFiltering ? <button type="button" className="atlas-wiki" onClick={() => {
                  setVaultQuery(""); setCategoryFilter("all");
                }}>清除筛选</button> : !recent && !!vaultTree.folders.length && (
                  <div className="atlas-row">
                    <button type="button" className="atlas-wiki" onClick={expandAllFolders}>全展开</button>
                    <button type="button" className="atlas-wiki" onClick={collapseAllFolders}>全收起</button>
                  </div>
                )}
              </div>
            </div>
            <IndexList label="知识库目录树" selection={`${selectedDocId}-${recent}-${isVaultFiltering}`}>
              {docsQuery.error ? <ErrorBanner inline {...docsQuery.error} onRetry={refreshDocs} /> :
                docsQuery.isLoading ? <Pending label="读取目录…" /> :
                !filteredVaultDocs.length ? <Blank title={isVaultFiltering ? "没有匹配的文档" : "知识库为空"} /> :
                recent || isVaultFiltering
                  ? (recent ? recentDocs : filteredVaultDocs).map((doc) => docRow(doc, 0))
                  : renderVaultTree(vaultTree, 0)}
            </IndexList>
          </aside>

          {docQuery.error ? <div className="atlas-log"><ErrorBanner inline {...docQuery.error} onRetry={docQuery.refresh} /></div> :
            docLoading || (docsQuery.isLoading && !docsQuery.error) ? <Pending label="读取文档正文与双向链接…" /> :
            docDetail ? (
              <DocumentReader key={`${docDetail.docId}-${docLine}`} handleRef={readerRef} doc={docDetail} line={docLine} editor={extensions?.DocumentEditorSlot}
                onDocUpdated={handleDocUpdated}
                onTrash={handleTrashDoc}
                onNotice={(message) => setNotice(message)}
                onOpen={jumpToVaultDoc}
                onBack={previous && (() => {
                  void (async () => {
                    if (!(await flushReader())) return;
                    setTrail(trail.slice(0, -1));
                    setVaultQuery("");
                    setCategoryFilter("all");
                    setDocLine(previous.line);
                    revealVaultDoc(previous.docId);
                    setView("vault");
                  })();
                })}
                actions={{
                  aiVisible: docDetail.aiVisible, focus, onFocus: focusToggle, busy: savingPrivacy,
                  onTogglePrivacy: () => void changePrivacy(() => handleToggleDocPrivacy(docDetail)),
                  onInspect: () => onInspectProvenance("vault_doc", docDetail.docId),
                }} />
            ) : <Blank title="从目录选择一篇文档">
              <div className="atlas-row">
                <button className="sf-btn sf-btn-primary sf-btn-sm" type="button" onClick={openNewDoc}>新建文档</button>
                <button className="sf-btn sf-btn-sm" type="button" onClick={openIngest}>录入文档</button>
              </div>
            </Blank>}
        </section>
      )}

      {view === "memories" && (
        <section className="atlas-frame atlas-workbench" aria-label="AI记忆库" data-focus={focus && !!focusMemory}>
          <aside className="atlas-index">
            <div className="atlas-index-tools">
              <QueryField label="检索标题、正文或标签" value={memQuery} onChange={setMemQuery} />
              <div className="atlas-row">
                <SfSelect ariaLabel="记忆类型筛选" value={memKindFilter} onChange={setMemKindFilter}
                  style={{ flex: 1, minWidth: 0 }}
                  options={[{value: "all", label: "全部类型"}, ...memKindChips.map(([value, count]) => (
                    {value, label: `${MEMORY_KIND_ZH[value] ?? value} · ${count}`}
                  ))]} />
                <SfSelect<MemVisibilityFilter> ariaLabel="可见性筛选" value={memVisibility} onChange={setMemVisibility}
                  style={{ flex: 1, minWidth: 0 }}
                  options={[{value: "all", label: "全部可见性"}, {value: "ai", label: "AI 可见"}, {value: "human", label: "仅人类"}]} />
              </div>
              <div className="atlas-split atlas-meta">
                <span>{filteredMemories.length} / {memories.length} 条</span>
                {(memQuery || memVisibility !== "all" || memKindFilter !== "all") && (
                  <button type="button" className="atlas-wiki" onClick={() => {
                    setMemQuery(""); setMemVisibility("all"); setMemKindFilter("all");
                  }}>清除筛选</button>
                )}
              </div>
            </div>
            <IndexList label="记忆列表" selection={focusMemory?.entryId ?? ""}>
              {memoriesQuery.error ? <ErrorBanner inline {...memoriesQuery.error} onRetry={refreshMemories} /> :
                memoriesQuery.isLoading ? <Pending label="读取 AI 记忆库…" /> :
                !filteredMemories.length ? <Blank title="没有匹配的记忆" /> :
                visibleMemories.map((m) => (
                  <button type="button" className="atlas-item atlas-memory" key={m.entryId}
                    aria-current={focusMemory?.entryId === m.entryId} onClick={() => setSelectedMemoryId(m.entryId)}>
                    <span className="atlas-row">
                      <strong className="atlas-truncate">{m.title}</strong>
                      <Badge tone="accent">{MEMORY_KIND_ZH[m.kind] ?? m.kind}</Badge>
                    </span>
                    <small className="atlas-row">
                      <span className="atlas-truncate">{m.scopeDisplayName}</span>
                      <StatusDot tone={m.aiVisible ? "ok" : "warn"} />{m.aiVisible ? "AI 可见" : "仅人类"}
                      <span>召回 {m.accessCount}</span>
                    </small>
                  </button>
                ))}
              {filteredMemories.length > MEMORY_PAGE_SIZE && (
                <button type="button" className="sf-btn sf-btn-sm sf-btn-soft" onClick={() => {
                  if (memoriesExpanded && !filteredMemories.slice(0, MEMORY_PAGE_SIZE).includes(focusMemory!)) setSelectedMemoryId("");
                  setMemoriesExpanded(!memoriesExpanded);
                }}>
                  {memoriesExpanded ? `收起至前 ${MEMORY_PAGE_SIZE} 条` : `展开剩余 ${filteredMemories.length - MEMORY_PAGE_SIZE} 条`}
                </button>
              )}
            </IndexList>
          </aside>
          {focusMemory ? (
            <MemoryReader key={focusMemory.entryId} entry={focusMemory}
              onInspect={(id) => onInspectProvenance("memory", id)}
              onTag={(tag) => { setFocus(false); setMemQuery(tag); setMemVisibility("all"); setMemKindFilter("all"); }}
              actions={{
                aiVisible: focusMemory.aiVisible, focus, onFocus: focusToggle, busy: savingPrivacy,
                onTogglePrivacy: () => void changePrivacy(() => handleToggleMemoryPrivacy(focusMemory)),
                onInspect: () => onInspectProvenance("memory", focusMemory.entryId),
              }} />
          ) : memoriesQuery.isLoading && !memoriesQuery.error ? <Pending label="读取记忆正文…" /> :
            <Blank title="暂无可显示的记忆">
              <button className="sf-btn sf-btn-sm" type="button" onClick={openNewMemory}>新建记忆</button>
            </Blank>}
        </section>
      )}
      {graphVisited && (
        <section className="atlas-graph-page" aria-label="双脑认知图谱" hidden={view !== "graph"}>
          <DualBrainGraphTab onOpenProvenance={onInspectProvenance} onError={setError}
            onNotice={setNotice} onOverviewChanged={() => {
              onOverviewChanged?.();
              void Promise.all([refreshDocs(), refreshMemories()]);
            }} />
        </section>
      )}
      {view === "ops" && (
        <VaultLedger links={brokenLinksQuery} batches={batchesQuery} onOpen={jumpToVaultDoc}
          onRollback={handleRollbackBatch} rolling={rollingBackBatchId} onIngest={openIngest} />
      )}
      {view === "trash" && (
        <VaultTrashPanel
          entries={trashQuery.data ?? []}
          loading={trashQuery.isLoading}
          error={trashQuery.error}
          onRetry={refreshTrash}
          onNotice={(message) => setNotice(message)}
          onError={setError}
          onRestored={handleTrashRestored}
          onPurged={handleTrashPurged}
        />
      )}

      {view !== "credentials" && onNavigateTab && <div className="atlas-row atlas-meta">
        相关工作区
        <button type="button" className="atlas-wiki" onClick={() => onNavigateTab("bots")}>职能库 ↗</button>
        <button type="button" className="atlas-wiki" onClick={() => onNavigateTab("evolution")}>进化分诊 ↗</button>
      </div>}

      <SfGlassModal open={newMemoryOpen} title="新建 AI 记忆" width={600}
        onClose={() => { if (!submitting) setNewMemoryOpen(false); }}
        subtitle="记录跨会话的规则、事实与经验。"
        footer={<>
          <button type="button" className="sf-btn sf-btn-ghost" disabled={submitting} onClick={() => setNewMemoryOpen(false)}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary"
            disabled={submitting || !memTitle.trim() || !memBody.trim()}
            onClick={() => void handleCreateMemory()}><BusyLabel busy={submitting} pending="写入中…">写入记忆库</BusyLabel></button>
        </>}>
        <div className="atlas-form">
          {formError && <ErrorBanner {...formError} onDismiss={() => setFormError(null)} />}
          <label>记忆标题
            <input className="sf-input" value={memTitle} onChange={(e) => setMemTitle(e.target.value)}
              placeholder="一句话概括要记住的内容" />
          </label>
          <label>记忆正文
            <textarea className="sf-textarea" rows={7} value={memBody} onChange={(e) => setMemBody(e.target.value)}
              placeholder="写清结论、依据与适用边界，支持 Markdown" />
          </label>
          <div className="atlas-fields">
            <label>记忆类型<SfSelect ariaLabel="记忆类型" value={memKind} options={MEM_KIND_OPTIONS} onChange={setMemKind} /></label>
            <label>归属项目标识
              <input className="sf-input" value={memScopeId} onChange={(e) => setMemScopeId(e.target.value)}
                placeholder="scopeId，留空归入 default" />
            </label>
          </div>
          <label className="atlas-access">
            <input type="checkbox" checked={memAiVisible} onChange={(e) => setMemAiVisible(e.target.checked)} />
            允许 AI 在工作时检索与注入这条记忆
          </label>
        </div>
      </SfGlassModal>

      <SfGlassModal open={newDocOpen} title="新建知识库文档" width={680}
        onClose={() => { if (!newDocSubmitting) setNewDocOpen(false); }}
        subtitle="将在知识库目录写入真实 Markdown 文件（UTF-8 无 BOM · LF），并建立首个版本、全文索引与标签。"
        footer={<>
          <button type="button" className="sf-btn sf-btn-ghost" disabled={newDocSubmitting} onClick={() => setNewDocOpen(false)}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary"
            disabled={newDocSubmitting || !newDocPath.trim() || !newDocContent.trim()}
            onClick={() => void handleCreateVaultDoc()}>
            <BusyLabel busy={newDocSubmitting} pending="创建中…">创建文档</BusyLabel>
          </button>
        </>}>
        <div className="atlas-form">
          {newDocError && <ErrorBanner {...newDocError} onDismiss={() => setNewDocError(null)} />}
          <label>知识库相对路径（必填，必须以 .md 结尾）
            <input className="sf-input sf-mono" value={newDocPath} onChange={(e) => setNewDocPath(e.target.value)}
              placeholder="notes/我的笔记.md" aria-label="新文档相对路径" />
            <small>禁止绝对路径、..、控制字符、Windows 保留名与 .superfish/.git/.tmp 目录；大小写不敏感查重。</small>
          </label>
          <label>初始内容（必填，Markdown；可包含 YAML frontmatter 与 [[双向链接]]）
            <textarea className="sf-textarea" rows={10} value={newDocContent} onChange={(e) => setNewDocContent(e.target.value)}
              placeholder={"# 标题\n\n正文…"} aria-label="新文档初始内容" />
          </label>
          <label className="atlas-access">
            <input type="checkbox" checked={newDocAiVisible} onChange={(e) => setNewDocAiVisible(e.target.checked)} />
            允许 AI 在工作时检索与注入这篇文档
          </label>
        </div>
      </SfGlassModal>

      <SfGlassModal open={ingestOpen} title="批量录入个人知识库" width={650}
        onClose={() => { if (!submitting) setIngestOpen(false); }}
        subtitle="每次录入生成一个 Markdown 文件，可在「断链与入库」整批回滚。"
        footer={<>
          <button type="button" className="sf-btn sf-btn-ghost" disabled={submitting} onClick={() => setIngestOpen(false)}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary" disabled={submitting || !batchFilePath.trim() || !batchContent.trim()}
            onClick={() => void handleIngestBatch()}><BusyLabel busy={submitting} pending="写入中…">录入知识库</BusyLabel></button>
        </>}>
        <div className="atlas-form">
          {formError && <ErrorBanner {...formError} onDismiss={() => setFormError(null)} />}
          <div className="atlas-fields">
            <label>录入来源
              <SfSelect ariaLabel="录入来源" value={batchSourceKind} options={BATCH_SOURCE_OPTIONS} onChange={setBatchSourceKind} />
            </label>
            <label>批次说明
              <input className="sf-input" value={batchLabel} onChange={(e) => setBatchLabel(e.target.value)} placeholder="例如 12 月产品纪要" />
            </label>
          </div>
          <label>Markdown 正文
            <textarea className="sf-textarea" rows={8} value={batchContent} onChange={(e) => setBatchContent(e.target.value)}
              placeholder="粘贴飞书或 Markdown 原文，支持 [[双向链接]] 与文档属性" />
          </label>
          <label>知识库相对路径
            <input className="sf-input sf-mono" value={batchFilePath} onChange={(e) => setBatchFilePath(e.target.value)}
              placeholder={DEFAULT_INGEST_PATH} />
            <small className={vaultDocs.some((doc) => doc.relPath === batchFilePath.trim()) ? "atlas-issue" : "atlas-meta"}>
              同名文件会被新版本覆盖，请核对路径。
            </small>
          </label>
          <label className="atlas-access">
            <input type="checkbox" checked={batchAiVisible} onChange={(e) => setBatchAiVisible(e.target.checked)} />
            允许 AI 在工作时检索与注入这篇文档
          </label>
        </div>
      </SfGlassModal>
      {/* ── 居中弹窗三：缺失文档自愈处理 ─────────────────────────────────── */}
      <SfGlassModal
        open={healOpen}
        onClose={() => setHealOpen(false)}
        title="缺失文档自愈处理"
        subtitle="从库内历史快照一键还原，或确认永久删除并阻止再次恢复"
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
              <BusyLabel busy={reconciling} pending="对账中…">重新盘面对账</BusyLabel>
            </button>
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {error && <ErrorBanner {...error} onDismiss={() => setError(null)} />}
          {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
          {vaultRootMissing ? (
            <div className="sf-alert-strip" data-tone="danger" role="alert">
              <strong>知识库托管目录在磁盘上不存在</strong>
              <span style={{ color: "var(--sf-ink-2)", wordBreak: "break-all" }}>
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
                      style={{ color: "var(--sf-ink-3)", wordBreak: "break-all" }}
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
                  onClick={() => { setHealOpen(false); onGoToStorageSettings(); }}
                >
                  前往重绑目录 →
                </button>
              ) : null}
            </div>
          ) : null}

          {reconcile ? (
            <div className="sf-mono" style={{ color: "var(--sf-ink-3)" }}>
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
            <span style={{ color: "var(--sf-ink-3)" }}>
              当前磁盘上没有缺失的知识库文档，无需自愈处理。
            </span>
          ) : null}
        </div>
      </SfGlassModal>
    </div>
  );
}
