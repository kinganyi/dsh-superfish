/**
 * Lens「知识记忆」— 双库切换：「知识文档」（vault_doc，左目录右阅读/编辑）与「AI 记忆」（mem_entries）。
 * - 知识文档：多层真目录树（buildVaultTree + filterVaultTree），舒适 Markdown 阅读（SafeMarkdownReader
 *   + frontmatter 折叠 + wikilink 芯片化），保留编辑、版本、断链/导入工具与回收站入口。
 * - AI 记忆：/memories 列表（类型分组 + 范围筛选 + 搜索）、/n1/knowledge/items/mem:<id> 阅读正文、
 *   可见性开关与 POST /memories 新建/取代编辑；两库共用同一 Markdown 阅读器。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  SfButton,
  SfChevronDownIcon,
  SfChevronRightIcon,
  SfEditIcon,
  SfFileIcon,
  SfFolderIcon,
  SfInput,
  SfLinkIcon,
  SfPlusIcon,
  SfRefreshIcon,
  SfSelect,
  SfSwitch,
  SfTabs,
  SfTextarea,
} from "../ui/index.ts";
import { FocusCorners, InspectionPanel } from "../scenes/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { SafeMarkdownReader } from "../../delivery/SafeMarkdownReader.tsx";
import { UI_RESHAPE_ART_URLS } from "../../agent/home/portrait/assets/manifest.ts";
import { ArtFrame } from "./ArtFrame.tsx";
import type { KnowledgeVault } from "./useKnowledgeVault.ts";
import type { MemoryCollection } from "./useMemoryCollection.ts";
import { KnowledgeToolsDialog, type ToolsImportKind } from "./KnowledgeToolsDialog.tsx";
import {
  filterVaultTree,
  folderIdFromDir,
  formatDateTime,
  formatWikilinksForReader,
  memoryKindLabel,
  memoryScopeLabel,
  parseFrontmatterBlock,
} from "./memoryLiveMappers.ts";
import type { KnowledgeDoc, MemoryItem, VaultFolderNode } from "./types.ts";

export type KnowledgeLibraryKind = "docs" | "memories";

export interface KnowledgeLensProps {
  readonly vault: KnowledgeVault;
  readonly themeMode: "light" | "dark";
  readonly hideSidePanels: boolean;
  readonly onSidePanelChange: (open: boolean) => void;
  readonly onStatus: (message: string) => void;
  readonly library?: KnowledgeLibraryKind;
  readonly onLibraryChange?: (next: KnowledgeLibraryKind) => void;
  readonly memoryCollection?: MemoryCollection;
}

const MEMORY_KIND_ORDER = ["fact", "rule", "lesson", "procedure", "preference"] as const;

function blockIndexForLine(content: string, line: number): number {
  const blocks = content.split(/\n\n+/);
  let acc = 1;
  for (let i = 0; i < blocks.length; i += 1) {
    const lines = (blocks[i] ?? "").split("\n").length;
    if (line < acc + lines) return i;
    acc += lines + 1;
  }
  return Math.max(0, blocks.length - 1);
}

function ComfortableMarkdown(props: { readonly markdown: string }): ReactElement {
  const parsed = useMemo(() => {
    const { fields, body } = parseFrontmatterBlock(props.markdown);
    return { fields, body: formatWikilinksForReader(body) };
  }, [props.markdown]);

  return (
    <div className="mem-markdown-doc">
      {parsed.fields.length > 0 ? (
        <details className="mem-reader-frontmatter" data-testid="kb-frontmatter">
          <summary>文档属性 · {parsed.fields.length} 项</summary>
          <dl className="mem-reader-fm-list">
            {parsed.fields.map((f, i) => (
              <div key={`${f.key}-${i}`} className="mem-reader-fm-row">
                <dt>{f.key}</dt>
                <dd>{f.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : null}
      <SafeMarkdownReader markdownText={parsed.body} compact />
    </div>
  );
}

interface DocTreeRenderCtx {
  readonly currentDocId: string;
  readonly isDirty: boolean;
  readonly mode: "read" | "edit";
  readonly draftTitle: string;
  readonly expandedPaths: ReadonlySet<string>;
  readonly forceExpanded: boolean;
  readonly onToggleFolder: (path: string) => void;
  readonly onSelectDoc: (docId: string) => void;
}

function renderTreeDoc(doc: KnowledgeDoc, depth: number, ctx: DocTreeRenderCtx): ReactNode {
  const active = doc.id === ctx.currentDocId;
  const shownTitle =
    active && ctx.isDirty && ctx.mode === "edit" ? ctx.draftTitle || "未命名文档" : doc.title;
  return (
    <button
      key={doc.id}
      type="button"
      role="treeitem"
      className="mem-tree-doc"
      data-active={active ? "true" : "false"}
      aria-selected={active}
      aria-level={depth + 1}
      data-unsaved={doc.unsavedNew ? "true" : "false"}
      data-testid={`kb-doc-${doc.id}`}
      title={doc.relPath || doc.title}
      style={{ paddingLeft: `${depth === 0 ? 26 : 32 + (depth - 1) * 14}px` }}
      onClick={() => ctx.onSelectDoc(doc.id)}
    >
      <SfFileIcon size={16} />
      <span className="mem-tree-label">{shownTitle}</span>
      {doc.unsavedNew ? <span className="mem-tree-draft-tag">草稿</span> : null}
    </button>
  );
}

function renderTreeFolder(node: VaultFolderNode, depth: number, ctx: DocTreeRenderCtx): ReactNode {
  const expanded = ctx.forceExpanded || ctx.expandedPaths.has(node.path);
  return (
    <div key={node.path} role="none" className="mem-tree-branch">
      <button
        type="button"
        role="treeitem"
        className="mem-tree-folder"
        aria-expanded={expanded}
        aria-level={depth + 1}
        data-testid={`kb-folder-${folderIdFromDir(node.path)}`}
        data-folder-path={node.path}
        title={node.path}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        onClick={() => ctx.onToggleFolder(node.path)}
      >
        {expanded ? <SfChevronDownIcon size={16} /> : <SfChevronRightIcon size={16} />}
        <SfFolderIcon size={16} />
        <span className="mem-tree-label">{node.name}</span>
        <span className="mem-tree-count">{node.totalDocs}</span>
      </button>
      {expanded ? (
        <div className="mem-tree-children" role="group">
          {node.folders.map((child) => renderTreeFolder(child, depth + 1, ctx))}
          {node.docs.map((doc) => renderTreeDoc(doc, depth + 1, ctx))}
          {node.folders.length === 0 && node.docs.length === 0 ? (
            <div className="mem-kb-note mem-kb-folder-empty">空目录</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function KnowledgeLens(props: KnowledgeLensProps): ReactElement {
  const { vault, onSidePanelChange, onStatus, themeMode, hideSidePanels } = props;
  const library: KnowledgeLibraryKind = props.library ?? "docs";
  const memLib = props.memoryCollection;
  const onLibraryChange = props.onLibraryChange;
  const currentDoc = vault.currentDoc;
  const mode = vault.mode;
  const isDirty = vault.isDirty;

  const [versionOpen, setVersionOpen] = useState(false);
  const [versionTab, setVersionTab] = useState("versions");
  const [previewVer, setPreviewVer] = useState<number | null>(null);
  const [restoreConfirmVer, setRestoreConfirmVer] = useState<number | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [reconcileNote, setReconcileNote] = useState<string | null>(null);
  const [reconcileWarn, setReconcileWarn] = useState(false);
  const [reconcileBusy, setReconcileBusy] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsTab, setToolsTab] = useState("import");
  const [toolsKind, setToolsKind] = useState<ToolsImportKind>("feishu");
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [reloadConfirm, setReloadConfirm] = useState(false);
  const [highlightBlock, setHighlightBlock] = useState<number | null>(null);
  const [aiPendingIntent, setAiPendingIntent] = useState<
    { readonly kind: "select"; readonly id: string } | { readonly kind: "new" } | null
  >(null);
  const importAnchorRef = useRef<HTMLDivElement | null>(null);
  const toolsMenuRef = useRef<HTMLDivElement | null>(null);
  const readerColRef = useRef<HTMLDivElement | null>(null);
  const aiListRef = useRef<HTMLDivElement | null>(null);
  const lastRevealNonceRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sidePanelShown = library === "docs" && versionOpen && !hideSidePanels && !toolsOpen;
  const guardDialogOpen = vault.guardPresentation === "dialog";

  useEffect(() => {
    if (guardDialogOpen && toolsOpen) setToolsOpen(false);
  }, [guardDialogOpen, toolsOpen]);

  useEffect(() => {
    onSidePanelChange(sidePanelShown);
  }, [sidePanelShown, onSidePanelChange]);

  useEffect(() => {
    return () => onSidePanelChange(false);
  }, [onSidePanelChange]);

  useEffect(() => {
    if (hideSidePanels && versionOpen) setVersionOpen(false);
  }, [hideSidePanels, versionOpen]);

  useEffect(() => {
    if (!importOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (importAnchorRef.current && target && importAnchorRef.current.contains(target)) return;
      setImportOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [importOpen]);

  useEffect(() => {
    if (!toolsMenuOpen) return;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      if (toolsMenuRef.current && target && toolsMenuRef.current.contains(target)) return;
      setToolsMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setToolsMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [toolsMenuOpen]);

  // Reset per-document side state when the selected doc changes.
  useEffect(() => {
    setPreviewVer(null);
    setRestoreConfirmVer(null);
    setReloadConfirm(false);
    setHighlightBlock(null);
    setVersionOpen(false);
    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [currentDoc?.id]);

  // Reveal signal from deep links: open a specific version or highlight a line approximation.
  useEffect(() => {
    const signal = vault.revealSignal;
    if (!signal || !currentDoc || signal.docId !== currentDoc.id) return;
    if (signal.nonce === lastRevealNonceRef.current) return;
    lastRevealNonceRef.current = signal.nonce;
    if (signal.version !== undefined) {
      setToolsOpen(false);
      setVersionOpen(true);
      setVersionTab("versions");
      setPreviewVer(signal.version);
      setRestoreConfirmVer(null);
      void vault.loadVersions();
      void vault.loadVersionContent(signal.version);
    }
    if (signal.line !== undefined) {
      const idx = blockIndexForLine(currentDoc.content, signal.line);
      setHighlightBlock(idx);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => setHighlightBlock(null), 3200);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.revealSignal?.nonce, currentDoc?.id]);

  useEffect(() => {
    if (highlightBlock === null || library !== "docs") return undefined;
    const root = readerColRef.current;
    if (!root) return undefined;
    const blocks = root.querySelectorAll<HTMLElement>(".sf-dl-md > *");
    if (blocks.length === 0) return undefined;
    const idx = Math.min(Math.max(0, highlightBlock), blocks.length - 1);
    const el = blocks[idx]!;
    el.classList.add("mem-reveal-hit");
    try {
      if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
    } catch {
      /* jsdom */
    }
    return () => el.classList.remove("mem-reveal-hit");
  }, [highlightBlock, library, currentDoc?.id, currentDoc?.loaded, currentDoc?.content]);

  useEffect(() => {
    if (library === "memories" && memLib?.selectedId && aiListRef.current) {
      try {
        const activeEl = aiListRef.current.querySelector<HTMLElement>('.mem-aimem-item[data-active="true"]');
        if (activeEl && typeof activeEl.scrollIntoView === "function") {
          activeEl.scrollIntoView({ block: "nearest" });
        }
      } catch {
        /* jsdom */
      }
    }
  }, [library, memLib?.selectedId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const q = vault.knowledgeQuery.trim();
  const treeFilter = useMemo(
    () => filterVaultTree(vault.folderTree, vault.knowledgeQuery),
    [vault.folderTree, vault.knowledgeQuery],
  );
  const visibleDocCount = treeFilter.totalDocs;
  const expandedSet = useMemo(() => new Set(vault.expandedFolders), [vault.expandedFolders]);

  const historyVersions = useMemo(() => {
    if (!currentDoc) return [];
    return [...vault.versions].sort((a, b) => b.version - a.version);
  }, [vault.versions, currentDoc]);

  const aiCategoryOptions = useMemo(() => {
    const cats = memLib?.categories ?? ["全部"];
    return cats.map((c) => ({ value: c, label: c === "全部" ? "全部类型" : c }));
  }, [memLib?.categories]);

  const aiKindOptions = useMemo(() => {
    const kinds: string[] = [...MEMORY_KIND_ORDER];
    if (memLib?.draftKind && !kinds.includes(memLib.draftKind)) kinds.push(memLib.draftKind);
    return kinds.map((k) => ({ value: k, label: memoryKindLabel(k) }));
  }, [memLib?.draftKind]);

  const aiScopeFilterOptions = useMemo(
    () => [
      { value: "all", label: "全部范围" },
      { value: "project", label: memoryScopeLabel("project") },
      { value: "bot", label: memoryScopeLabel("bot") },
      { value: "role", label: memoryScopeLabel("role") },
      { value: "session", label: memoryScopeLabel("session") },
    ],
    [],
  );

  const aiScopeDraftOptions = useMemo(
    () => aiScopeFilterOptions.filter((o) => o.value !== "all"),
    [aiScopeFilterOptions],
  );

  const aiGroups = useMemo(() => {
    const list = memLib?.filteredMemories ?? [];
    const map = new Map<string, MemoryItem[]>();
    for (const m of list) {
      const arr = map.get(m.category);
      if (arr) arr.push(m);
      else map.set(m.category, [m]);
    }
    return Array.from(map.entries()).map(([label, items]) => ({ label, items }));
  }, [memLib?.filteredMemories]);

  const openTools = (tab: string, kind?: ToolsImportKind): void => {
    setImportOpen(false);
    setVersionOpen(false);
    setToolsMenuOpen(false);
    setToolsTab(tab);
    if (kind) setToolsKind(kind);
    setToolsOpen(true);
  };

  const handleImport = (kind: ToolsImportKind): void => {
    openTools("import", kind);
  };

  const handleQuickReconcile = async (): Promise<void> => {
    if (reconcileBusy) return;
    setReconcileBusy(true);
    try {
      const res = await vault.runReconcile();
      setReconcileWarn(!res.ok || !res.message.includes("一致"));
      setReconcileNote(res.message);
      onStatus(res.ok ? "已完成本地文件检查" : "本地文件检查失败");
    } finally {
      setReconcileBusy(false);
    }
  };

  const librarySwitch = (
    <div className="mem-lib-switch" data-testid="kb-library-tabs">
      <SfTabs
        tabs={[
          { id: "docs", label: "知识文档" },
          { id: "memories", label: "AI 记忆" },
        ]}
        activeId={library}
        onChange={(id) => onLibraryChange?.(id === "memories" ? "memories" : "docs")}
        ariaLabel="切换知识文档与 AI 记忆"
        variant="pill"
      />
    </div>
  );

  const treeCtx: DocTreeRenderCtx = {
    currentDocId: currentDoc?.id ?? "",
    isDirty,
    mode,
    draftTitle: vault.draftTitle,
    expandedPaths: expandedSet,
    forceExpanded: q.length > 0,
    onToggleFolder: (path) => vault.toggleFolder(path),
    onSelectDoc: (docId) => vault.requestKnowledgeAction({ kind: "select-doc", docId }),
  };

  /* ------------------------------ 知识文档 rail & main ------------------------------ */

  const docRail = (
    <>
      <div className="mem-kb-rail-actions">
        <SfButton
          variant="secondary"
          size="sm"
          data-testid="kb-new-doc"
          icon={<SfPlusIcon size={16} />}
          onClick={() => vault.requestKnowledgeAction({ kind: "new-doc" })}
        >
          新建文档
        </SfButton>
        <div className="mem-import-anchor" ref={importAnchorRef}>
          <SfButton
            variant="ghost"
            size="sm"
            data-testid="kb-import-btn"
            aria-haspopup="menu"
            aria-expanded={importOpen}
            onClick={() => setImportOpen((v) => !v)}
          >
            导入
          </SfButton>
          {importOpen ? (
            <div className="mem-import-menu" role="menu" aria-label="导入方式" data-testid="kb-import-menu">
              <button
                type="button"
                role="menuitem"
                className="mem-import-item"
                data-testid="kb-import-feishu"
                onClick={() => handleImport("feishu")}
              >
                飞书文档
              </button>
              <button
                type="button"
                role="menuitem"
                className="mem-import-item"
                data-testid="kb-import-md"
                onClick={() => handleImport("markdown")}
              >
                Markdown 文件
              </button>
              <button
                type="button"
                role="menuitem"
                className="mem-import-item"
                data-testid="kb-import-ai"
                onClick={() => handleImport("ai")}
              >
                AI 整理
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="mem-kb-rail-search">
        <SfInput
          className="mem-kb-search-input"
          data-testid="kb-doc-search"
          aria-label="搜索知识文档"
          placeholder="搜索文档标题或路径"
          value={vault.knowledgeQuery}
          onChange={(e) => vault.setKnowledgeQuery(e.target.value)}
        />
      </div>

      <div className="mem-kb-tree" data-testid="kb-tree" role="tree" aria-label="知识文档树">
        {vault.loading && vault.docs.length === 0 ? (
          <div className="mem-kb-note" role="status">
            正在读取目录…
          </div>
        ) : vault.docs.length === 0 ? (
          <div className="mem-kb-note" data-testid="kb-tree-empty" role="status">
            {q ? "没有匹配的文档" : "还没有文档，点「新建文档」开始。"}
          </div>
        ) : visibleDocCount === 0 ? (
          <div className="mem-kb-note" data-testid="kb-tree-empty" role="status">
            没有匹配「{vault.knowledgeQuery.trim()}」的文档
          </div>
        ) : (
          <>
            {treeFilter.tree.folders.map((folder) => renderTreeFolder(folder, 0, treeCtx))}
            {treeFilter.tree.docs.map((doc) => renderTreeDoc(doc, 0, treeCtx))}
          </>
        )}
      </div>

      <div className="mem-kb-rail-foot">
        {reconcileNote ? (
          <div
            className="mem-kb-reconcile"
            data-testid="kb-reconcile-note"
            role={reconcileWarn ? "alert" : "status"}
            style={reconcileWarn ? { background: "var(--sf-warn-soft)", borderColor: "var(--sf-warn-border)" } : undefined}
          >
            {reconcileNote}
          </div>
        ) : null}
        <SfButton
          variant="secondary"
          size="sm"
          data-testid="kb-reconcile-btn"
          disabled={reconcileBusy}
          onClick={() => void handleQuickReconcile()}
        >
          {reconcileBusy ? "检查中…" : "检查本地文件"}
        </SfButton>
      </div>
    </>
  );

  const renderDocMain = (): ReactNode => {
    if (!currentDoc) {
      return (
        <>
          {vault.loading ? (
            <section className="mem-section-card mem-kb-doc-card" data-testid="kb-loading">
              <SfLoading scene="memory" variant="block" label="正在翻开书架…" delayMs={120} testId="kb-loading-view" />
            </section>
          ) : vault.loadError ? (
            <section className="mem-section-card mem-kb-doc-card" role="alert" data-testid="kb-load-error">
              <h2 className="mem-kb-title">目录暂时没有读出来</h2>
              <p className="mem-kb-edit-hint">{vault.loadError}</p>
              <div className="mem-proposal-actions">
                <SfButton variant="primary" data-testid="kb-retry" onClick={() => void vault.refreshDocs()}>
                  重试
                </SfButton>
              </div>
            </section>
          ) : (
            <section className="mem-section-card mem-kb-doc-card mem-kb-empty" data-testid="kb-empty-state">
              <FocusCorners active inset={-4} />
              <ArtFrame
                src={UI_RESHAPE_ART_URLS.stillLife}
                alt="画本与植物静物水彩插画"
                className="mem-kb-empty-art"
                position="center 60%"
                eager
              />
              <div className="mem-empty-copy">
                <h2 className="mem-kb-title">还没有知识文档</h2>
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    data-testid="kb-new-doc-empty"
                    icon={<SfPlusIcon size={16} />}
                    onClick={() => vault.requestKnowledgeAction({ kind: "new-doc" })}
                  >
                    新建第一篇文档
                  </SfButton>
                  <SfButton variant="secondary" data-testid="kb-tools-empty" onClick={() => openTools("import")}>
                    导入与来源
                  </SfButton>
                </div>
              </div>
            </section>
          )}
        </>
      );
    }

    const figureAsset =
      currentDoc.figureAsset === "artworkV1" || currentDoc.figureAsset === "artworkV2"
        ? currentDoc.figureAsset
        : undefined;
    const figureCaption = currentDoc.figureCaption?.trim() ? currentDoc.figureCaption.trim() : undefined;
    const docFigure = figureAsset ? (
      <figure className="mem-doc-figure" data-testid="kb-doc-figure" data-figure-asset={figureAsset}>
        <ArtFrame
          src={figureAsset === "artworkV2" ? UI_RESHAPE_ART_URLS.artworkV2 : UI_RESHAPE_ART_URLS.artworkV1}
          alt={figureCaption ?? "海雾主题水彩配图"}
          className="mem-doc-figure-frame"
          fit="contain"
          position="center 56%"
          eager
        />
        {figureCaption ? <figcaption className="mem-doc-caption">{figureCaption}</figcaption> : null}
      </figure>
    ) : null;
    const saveStatusText = vault.saveStatusText;
    const isConflict = vault.saveErrorCode === "VAULT_CONFLICT";
    const isMasked = vault.saveErrorCode === "MASKED_DOCUMENT_BODY";
    const isNewDraft = currentDoc.unsavedNew === true;
    const reloadConfirmRow = (
      <div className="mem-kb-confirm-row" data-testid="kb-reload-confirm-row">
        <span>加载最新会覆盖当前未保存的草稿，确认继续？</span>
        <SfButton
          variant="primary"
          size="sm"
          data-testid="kb-reload-confirm"
          disabled={vault.saving}
          onClick={() => {
            void vault.reloadCurrentDocFromServer().then((ok) => {
              if (ok) setReloadConfirm(false);
            });
          }}
        >
          确认加载最新
        </SfButton>
        <SfButton
          variant="secondary"
          size="sm"
          data-testid="kb-reload-cancel"
          onClick={() => setReloadConfirm(false)}
        >
          暂不加载
        </SfButton>
      </div>
    );

    return (
      <section className="mem-section-card mem-kb-doc-card" aria-label="文档阅读与编辑纸面">
        <FocusCorners active={sidePanelShown} inset={-4} />
        <header className="mem-kb-doc-head">
          <div className="mem-kb-title-group">
            {mode === "edit" && isNewDraft ? (
              <SfInput
                className="mem-kb-title-input"
                data-testid="kb-title-input"
                aria-label="文档标题"
                value={vault.draftTitle}
                onChange={(e) => vault.setDraftTitle(e.target.value)}
              />
            ) : (
              <h2 className="mem-kb-title" data-testid="kb-doc-title">
                {currentDoc.title}
              </h2>
            )}
            <span className="mem-ver-chip" data-testid="kb-version-chip" data-unsaved={isNewDraft ? "true" : "false"}>
              {vault.versionChipText}
            </span>
            <span className="mem-save-status" data-testid="kb-save-status" data-dirty={isDirty ? "true" : "false"}>
              {saveStatusText}
            </span>
          </div>
          <div className="mem-kb-head-actions">
            <div data-testid="kb-mode-tabs">
              <SfTabs
                tabs={[
                  { id: "read", label: "阅读" },
                  { id: "edit", label: "编辑", disabled: !currentDoc.loaded || currentDoc.canEdit === false },
                ]}
                activeId={mode}
                onChange={(id) =>
                  vault.requestKnowledgeAction({ kind: "mode", mode: id === "edit" ? "edit" : "read" })
                }
                ariaLabel="阅读与编辑方式"
                variant="pill"
              />
            </div>
            <SfButton
              variant="secondary"
              size="sm"
              data-testid="kb-version-panel-btn"
              icon={<SfLinkIcon size={16} />}
              onClick={() => {
                setToolsOpen(false);
                setVersionOpen(true);
                setVersionTab("versions");
                setPreviewVer(null);
                setRestoreConfirmVer(null);
                void vault.loadVersions();
              }}
            >
              版本与来源
            </SfButton>
            <div className="mem-import-anchor" ref={toolsMenuRef}>
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="kb-tools-btn"
                aria-haspopup="menu"
                aria-expanded={toolsMenuOpen}
                onClick={() => setToolsMenuOpen((v) => !v)}
              >
                整理与治理
              </SfButton>
              {toolsMenuOpen ? (
                <div
                  className="mem-import-menu"
                  role="menu"
                  aria-label="整理与治理"
                  data-testid="kb-tools-menu"
                  style={{ right: 0, left: "auto" }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="mem-import-item"
                    data-testid="kb-menu-import"
                    onClick={() => openTools("import")}
                  >
                    文件与导入
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="mem-import-item"
                    data-testid="kb-menu-maintenance"
                    onClick={() => openTools("maintenance")}
                  >
                    回收站与断链
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="mem-import-item"
                    data-testid="kb-menu-relink"
                    onClick={() => openTools("relink")}
                  >
                    修复断链
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </header>

        {vault.pendingAction && vault.guardPresentation === "inline" ? (
          <div className="mem-guard-bar" data-testid="kb-unsaved-guard" role="status">
            <div className="mem-guard-text">这篇文档还有没保存的修改：</div>
            <div className="mem-guard-actions">
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="kb-guard-discard"
                disabled={vault.saving}
                onClick={() => void vault.resolveGuard("discard")}
              >
                放弃修改并查看
              </SfButton>
              <SfButton
                variant="primary"
                size="sm"
                data-testid="kb-guard-save"
                disabled={vault.saving}
                onClick={() => void vault.resolveGuard("save")}
              >
                {vault.saving ? "保存中…" : "保存后查看"}
              </SfButton>
              <SfButton
                variant="ghost"
                size="sm"
                data-testid="kb-guard-stay"
                disabled={vault.saving}
                onClick={() => void vault.resolveGuard("continue")}
              >
                继续编辑
              </SfButton>
            </div>
          </div>
        ) : null}

        {vault.externalUpdate && !vault.saveError ? (
          <div className="mem-alert mem-kb-save-error" role="status" data-testid="kb-external-update">
            <div className="mem-kb-error-body">
              <div>
                <strong>这篇文档在外部有更新。</strong>
                <span>当前草稿已保留，加载最新会覆盖草稿。</span>
              </div>
              {reloadConfirm ? (
                reloadConfirmRow
              ) : (
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    size="sm"
                    data-testid="kb-external-reload"
                    onClick={() => setReloadConfirm(true)}
                  >
                    加载最新内容
                  </SfButton>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="kb-external-keep"
                    onClick={vault.dismissExternalUpdate}
                  >
                    保留我的草稿
                  </SfButton>
                </div>
              )}
            </div>
          </div>
        ) : null}

        {vault.saveError ? (
          <div className="mem-alert mem-kb-save-error" role="alert" data-testid="kb-save-error">
            {isConflict ? (
              <div className="mem-kb-error-body">
                <div>
                  <strong>这篇文档刚在别处更新过。</strong>
                  <span>你的修改还在编辑框里，可先复制再加载最新。</span>
                </div>
                {reloadConfirm ? (
                  reloadConfirmRow
                ) : (
                  <div className="mem-proposal-actions">
                    <SfButton
                      variant="primary"
                      size="sm"
                      data-testid="kb-reload-latest"
                      onClick={() => setReloadConfirm(true)}
                    >
                      加载最新内容
                    </SfButton>
                    <SfButton
                      variant="secondary"
                      size="sm"
                      data-testid="kb-keep-draft"
                      onClick={vault.clearSaveError}
                    >
                      保留我的草稿
                    </SfButton>
                  </div>
                )}
              </div>
            ) : isMasked ? (
              <div className="mem-kb-error-body" data-testid="kb-masked-error">
                <div>
                  <strong>当前是脱敏后的查阅文本。</strong>
                  <span>请加载原文底稿后再编辑保存。</span>
                </div>
                {reloadConfirm ? (
                  reloadConfirmRow
                ) : (
                  <div className="mem-proposal-actions">
                    <SfButton
                      variant="primary"
                      size="sm"
                      data-testid="kb-reload-latest"
                      onClick={() => setReloadConfirm(true)}
                    >
                      加载原文底稿
                    </SfButton>
                    <SfButton
                      variant="secondary"
                      size="sm"
                      data-testid="kb-keep-draft"
                      onClick={vault.clearSaveError}
                    >
                      保留我的草稿
                    </SfButton>
                  </div>
                )}
              </div>
            ) : (
              <div className="mem-kb-error-body">
                <span>
                  {vault.saveErrorCode === "VAULT_DOC_EXISTS"
                    ? "同名路径已存在，请修改标题或位置后重试。"
                    : `保存失败：${vault.saveError}`}
                </span>
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    size="sm"
                    data-testid="kb-save-retry"
                    disabled={vault.saving}
                    onClick={() => {
                      if (vault.pendingAction) void vault.resolveGuard("save");
                      else void vault.saveCurrentDoc();
                    }}
                  >
                    重试保存
                  </SfButton>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    data-testid="kb-save-error-dismiss"
                    onClick={vault.clearSaveError}
                  >
                    关闭提示
                  </SfButton>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {vault.docError && mode === "read" ? (
          <div className="mem-alert" role="alert" data-testid="kb-doc-error">
            <span>读取文档失败：{vault.docError}</span>
            <SfButton
              variant="secondary"
              size="sm"
              data-testid="kb-doc-retry"
              onClick={() => {
                if (currentDoc) void vault.refreshDocs(currentDoc.id);
              }}
            >
              重试
            </SfButton>
          </div>
        ) : null}

        {mode === "read" ? (
          <div className="mem-kb-scroll" data-testid="kb-reader-scroll">
            {vault.docLoading && !currentDoc.loaded ? (
              <div className="mem-origin-card" data-testid="kb-doc-loading" role="status">
                正在读取文档正文…
              </div>
            ) : (
              <div
                className="mem-reader-col"
                data-testid="kb-reader-body"
                data-doc-id={currentDoc.id}
                data-loaded={currentDoc.loaded ? "true" : "false"}
                ref={readerColRef}
              >
                {currentDoc.content.trim() === "" ? (
                  <>
                    <p className="mem-kb-edit-hint">这篇文档还没有正文，点「编辑」开始书写。</p>
                    {docFigure}
                  </>
                ) : (
                  <>
                    <ComfortableMarkdown markdown={currentDoc.content} />
                    {docFigure}
                  </>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="mem-kb-scroll">
            <div className="mem-kb-edit-wrap">
              <SfTextarea
                className="mem-kb-body-textarea"
                data-testid="kb-body-textarea"
                aria-label="文档正文编辑"
                value={vault.draftBody}
                placeholder="支持 Markdown 标题、列表、表格、代码块与引用。"
                onChange={(e) => vault.setDraftBody(e.target.value)}
                rows={10}
                maxAutoHeight={460}
              />
            </div>
          </div>
        )}

        {mode === "edit" ? (
          <div className="mem-kb-edit-bar">
            <span className="mem-kb-edit-hint">
              {isNewDraft
                ? "临时草稿尚未保存，点「取消」会自动移除。"
                : "修改未保存，点「保存」后写入知识记忆。"}
            </span>
            <div className="mem-kb-edit-actions">
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="kb-cancel-btn"
                disabled={vault.saving}
                onClick={vault.cancelEdit}
              >
                取消修改
              </SfButton>
              <SfButton
                variant="primary"
                size="sm"
                data-testid="kb-save-btn"
                disabled={vault.saving || vault.docLoading}
                onClick={() => void vault.saveCurrentDoc()}
              >
                {vault.saving ? "保存中…" : "保存"}
              </SfButton>
            </div>
          </div>
        ) : (
          <div className="mem-kb-read-foot">
            <span>来源：{currentDoc.relPath || currentDoc.sourceLink || "尚未记录路径"}</span>
            <span>更新于 {currentDoc.updatedLabel || "未知"}</span>
            {currentDoc.loaded && currentDoc.canEdit === false ? (
              <span data-testid="kb-readonly-note">磁盘文件缺失或正在变化，暂时只能阅读。</span>
            ) : null}
          </div>
        )}
      </section>
    );
  };

  const renderDocSidePanel = (): ReactNode => {
    if (!sidePanelShown || !currentDoc) return null;
    const isNewDraft = currentDoc.unsavedNew === true;
    return (
      <InspectionPanel
        open={sidePanelShown}
        onClose={() => setVersionOpen(false)}
        title="版本与来源"
        subtitle={`${currentDoc.title} · 当前 ${vault.versionChipText}`}
        tabs={[
          { id: "versions", label: "版本历史" },
          { id: "source", label: "来源与核对" },
        ]}
        activeTab={versionTab}
        onTabChange={(id) => setVersionTab(id === "source" ? "source" : "versions")}
      >
        {versionTab === "versions" ? (
          <div className="mem-timeline" data-testid="kb-version-list">
            {isNewDraft ? (
              <div className="mem-origin-card">这篇文档还没有保存过。</div>
            ) : vault.versionsLoading ? (
              <div className="mem-origin-card" role="status" data-testid="kb-versions-loading">
                正在读取版本历史…
              </div>
            ) : vault.versionsError ? (
              <div className="mem-inline-error" role="alert" data-testid="kb-versions-error">
                <span>{vault.versionsError}</span>
                <SfButton variant="secondary" size="sm" onClick={() => void vault.loadVersions()}>
                  重试
                </SfButton>
              </div>
            ) : historyVersions.length === 0 ? (
              <div className="mem-origin-card" data-testid="kb-versions-empty">
                还没有读到版本记录。
              </div>
            ) : (
              historyVersions.map((v) => {
                const isCurrent = v.version === currentDoc.version;
                const contentState = vault.versionContents[v.version];
                const open = previewVer === v.version;
                const confirming = restoreConfirmVer === v.version;
                return (
                  <div
                    key={v.version}
                    className="mem-ver-item"
                    data-testid={`kb-version-item-${v.version}`}
                    data-current={isCurrent ? "true" : "false"}
                  >
                    <div className="mem-ver-top">
                      <span className="mem-ver-label">{isCurrent ? `v${v.version}（当前）` : `v${v.version}`}</span>
                      <span className="mem-timeline-time">{v.timeLabel}</span>
                    </div>
                    <div className="mem-ver-note">{v.note}</div>
                    {!isCurrent ? (
                      <div className="mem-proposal-actions">
                        <SfButton
                          variant="ghost"
                          size="sm"
                          data-testid={`kb-preview-ver-${v.version}`}
                          onClick={() => {
                            if (open) {
                              setPreviewVer(null);
                            } else {
                              setPreviewVer(v.version);
                              if (!contentState?.content && !contentState?.loading) {
                                void vault.loadVersionContent(v.version);
                              }
                            }
                          }}
                        >
                          {open ? "收起内容" : "查看内容"}
                        </SfButton>
                        <SfButton
                          variant="secondary"
                          size="sm"
                          data-testid={`kb-restore-ver-${v.version}`}
                          disabled={vault.restoringVersion !== null}
                          onClick={() => setRestoreConfirmVer(confirming ? null : v.version)}
                        >
                          恢复此版本
                        </SfButton>
                      </div>
                    ) : null}
                    {confirming ? (
                      <div className="mem-kb-confirm-row" data-testid={`kb-restore-confirm-row-${v.version}`}>
                        <span>
                          恢复 v{v.version} 会生成新版本，当前版本内容不丢失。
                          {vault.isDirty ? "当前未保存草稿将被覆盖。" : ""}
                        </span>
                        <div className="mem-proposal-actions">
                          <SfButton
                            variant="primary"
                            size="sm"
                            data-testid={`kb-restore-confirm-${v.version}`}
                            disabled={vault.restoringVersion !== null}
                            onClick={() => {
                              void vault.restoreVersion(v.version).then((ok) => {
                                if (ok) {
                                  setRestoreConfirmVer(null);
                                  setPreviewVer(null);
                                }
                              });
                            }}
                          >
                            {vault.restoringVersion === v.version ? "恢复中…" : "确认恢复"}
                          </SfButton>
                          <SfButton
                            variant="ghost"
                            size="sm"
                            data-testid={`kb-restore-cancel-${v.version}`}
                            disabled={vault.restoringVersion !== null}
                            onClick={() => setRestoreConfirmVer(null)}
                          >
                            取消
                          </SfButton>
                        </div>
                      </div>
                    ) : null}
                    {!isCurrent && open ? (
                      <div className="mem-origin-card mem-version-preview mem-reader-col" data-testid={`kb-version-preview-${v.version}`}>
                        {contentState?.loading
                          ? "正在读取这个版本的内容…"
                          : contentState?.error
                            ? `读取失败：${contentState.error}`
                            : <ComfortableMarkdown markdown={contentState?.content ?? ""} />}
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            <div className="mem-field-label">来源与更新核对</div>
            <div className="mem-ctx-session" data-testid="kb-current-source">
              当前路径：{currentDoc.relPath || currentDoc.sourceLink || "尚未记录路径"}
              <br />
              更新时间：{formatDateTime(currentDoc.updatedAt ?? currentDoc.createdAt) || currentDoc.updatedLabel || "未知"}
            </div>
            <div className="mem-proposal-actions">
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="kb-open-relink-tool"
                onClick={() => openTools("relink")}
              >
                去修复断链
              </SfButton>
            </div>
          </>
        )}
      </InspectionPanel>
    );
  };

  /* ------------------------------ AI 记忆 rail & main ------------------------------- */

  const runAiIntent = (intent: { readonly kind: "select"; readonly id: string } | { readonly kind: "new" }): void => {
    if (!memLib) return;
    if (intent.kind === "new") memLib.beginCreate();
    else memLib.selectMemory(intent.id);
  };

  const requestAiIntent = (intent: { readonly kind: "select"; readonly id: string } | { readonly kind: "new" }): void => {
    if (!memLib) return;
    if (memLib.hasDirtyDrafts) {
      setAiPendingIntent(intent);
      return;
    }
    runAiIntent(intent);
  };

  const renderAiRail = (): ReactNode => (
    <>
      <div className="mem-kb-rail-actions">
        <SfButton
          variant="secondary"
          size="sm"
          data-testid="aimem-new-btn"
          icon={<SfPlusIcon size={16} />}
          onClick={() => requestAiIntent({ kind: "new" })}
        >
          新建记忆
        </SfButton>
        <SfButton
          variant="ghost"
          size="sm"
          data-testid="aimem-refresh-btn"
          aria-label="刷新记忆列表"
          icon={<SfRefreshIcon size={16} />}
          disabled={memLib?.memoriesLoading === true}
          onClick={() => void memLib?.refresh()}
        >
          刷新
        </SfButton>
      </div>
      <div className="mem-kb-rail-search">
        <SfInput
          className="mem-kb-search-input"
          data-testid="aimem-search"
          aria-label="搜索 AI 记忆"
          placeholder="搜索标题、正文或标签"
          value={memLib?.query ?? ""}
          onChange={(e) => memLib?.setQuery(e.target.value)}
        />
      </div>
      <div className="mem-aimem-filters">
        <SfSelect
          ariaLabel="按类型筛选记忆"
          value={memLib?.category ?? "全部"}
          options={aiCategoryOptions}
          onChange={(v) => memLib?.setCategory(v)}
        />
        <SfSelect
          ariaLabel="按范围筛选记忆"
          value={memLib?.scopeKind ?? "all"}
          options={aiScopeFilterOptions}
          onChange={(v) => memLib?.setScopeKind(v)}
        />
      </div>
      <div className="mem-aimem-list" ref={aiListRef} data-testid="aimem-list">
        {memLib?.memoriesError ? (
          <div className="mem-inline-error" role="alert" data-testid="aimem-list-error">
            <span>{memLib.memoriesError}</span>
            <SfButton variant="secondary" size="sm" onClick={() => void memLib.refresh()}>
              重试
            </SfButton>
          </div>
        ) : memLib?.memoriesLoading && memLib.memories.length === 0 ? (
          <div className="mem-kb-note" role="status">正在读取记忆…</div>
        ) : aiGroups.length === 0 ? (
          <div className="mem-kb-note" data-testid="aimem-list-empty" role="status">
            没有匹配的记忆
          </div>
        ) : (
          aiGroups.map((group) => (
            <section key={group.label} className="mem-aimem-group">
              <div className="mem-aimem-group-head">
                <span>{group.label}</span>
                <span className="mem-tree-count">{group.items.length}</span>
              </div>
              {group.items.map((m) => {
                const active = m.id === memLib?.selectedId && memLib.mode !== "new";
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="mem-aimem-item"
                    data-active={active ? "true" : "false"}
                    data-ai-visible={m.aiVisible ? "true" : "false"}
                    data-testid={`aimem-item-${m.id}`}
                    aria-pressed={active}
                    onClick={() => requestAiIntent({ kind: "select", id: m.id })}
                  >
                    <span className="mem-aimem-item-title">{m.title}</span>
                    <span className="mem-aimem-item-sub">{m.aiVisible ? "AI 可见" : "对 AI 隐藏"}</span>
                  </button>
                );
              })}
            </section>
          ))
        )}
      </div>
      <div className="mem-kb-rail-foot">
        {memLib?.memoriesTruncated ? <span className="mem-aimem-foot-note">显示最近 200 条，可搜索定位</span> : null}
      </div>
    </>
  );

  const renderAiMain = (): ReactNode => {
    if (!memLib) {
      return (
        <section className="mem-section-card mem-kb-doc-card mem-kb-empty" data-testid="aimem-empty-state">
          <p className="mem-kb-edit-hint">记忆数据尚未就绪。</p>
        </section>
      );
    }
    const isEditorMode = memLib.mode === "new" || memLib.mode === "edit";
    const targetMemory = memLib.selectedMemory;

    return (
      <section className="mem-section-card mem-kb-doc-card" aria-label="AI 记忆阅读与编辑">
        <FocusCorners active={false} inset={-4} />

        {aiPendingIntent && memLib.hasDirtyDrafts ? (
          <div className="mem-guard-bar" data-testid="aimem-guard-bar" role="status">
            <div className="mem-guard-text">这条记忆有未保存的修改</div>
            <div className="mem-guard-actions">
              <SfButton
                variant="secondary"
                size="sm"
                data-testid="aimem-guard-discard"
                disabled={memLib.saving}
                onClick={() => {
                  const intent = aiPendingIntent;
                  memLib.discardAllDrafts();
                  setAiPendingIntent(null);
                  runAiIntent(intent);
                }}
              >
                放弃并继续
              </SfButton>
              <SfButton
                variant="primary"
                size="sm"
                data-testid="aimem-guard-save"
                disabled={memLib.saving}
                onClick={() => {
                  const intent = aiPendingIntent;
                  void memLib.saveDraft().then((ok) => {
                    if (ok) {
                      setAiPendingIntent(null);
                      runAiIntent(intent);
                    }
                  });
                }}
              >
                {memLib.saving ? "保存中…" : "保存并继续"}
              </SfButton>
              <SfButton
                variant="ghost"
                size="sm"
                data-testid="aimem-guard-stay"
                onClick={() => setAiPendingIntent(null)}
              >
                继续编辑
              </SfButton>
            </div>
          </div>
        ) : null}

        {memLib.actionError ? (
          <div className="mem-alert mem-kb-save-error" role="alert" data-testid="aimem-action-error">
            <span>{memLib.actionError}</span>
            <SfButton variant="secondary" size="sm" onClick={memLib.clearActionError}>
              关闭提示
            </SfButton>
          </div>
        ) : null}

        {isEditorMode ? (
          <>
            <header className="mem-kb-doc-head">
              <div className="mem-kb-title-group">
                <SfInput
                  className="mem-kb-title-input"
                  data-testid="aimem-title-input"
                  aria-label="记忆标题"
                  placeholder="记忆标题"
                  value={memLib.draftTitle}
                  onChange={(e) => memLib.setDraftTitle(e.target.value)}
                />
                <span className="mem-ver-chip">
                  {memLib.mode === "new" ? "未保存草稿" : "编辑中"}
                </span>
              </div>
            </header>
            <div className="mem-aimem-form-meta">
              <div className="mem-aimem-form-field" data-testid="aimem-kind-select">
                <span className="mem-aimem-form-label">类型</span>
                <SfSelect
                  ariaLabel="记忆类型"
                  value={memLib.draftKind}
                  options={aiKindOptions}
                  onChange={(v) => memLib.setDraftKind(v)}
                />
              </div>
              <div className="mem-aimem-form-field" data-testid="aimem-scope-select">
                <span className="mem-aimem-form-label">范围</span>
                <SfSelect
                  ariaLabel="记忆范围"
                  value={memLib.draftScopeKind}
                  options={aiScopeDraftOptions}
                  onChange={(v) => memLib.setDraftScopeKind(v)}
                />
              </div>
              <div className="mem-aimem-form-field mem-aimem-tags-field">
                <SfInput
                  className="mem-kb-search-input"
                  data-testid="aimem-tags-input"
                  aria-label="记忆标签"
                  placeholder="标签，逗号分隔"
                  value={memLib.draftTags}
                  onChange={(e) => memLib.setDraftTags(e.target.value)}
                />
              </div>
            </div>
            <div className="mem-kb-scroll">
              <div className="mem-kb-edit-wrap">
                <SfTextarea
                  className="mem-kb-body-textarea"
                  data-testid="aimem-body-textarea"
                  aria-label="记忆正文编辑"
                  value={memLib.draftBody}
                  placeholder="支持 Markdown 标题、列表、表格与代码块。"
                  onChange={(e) => memLib.setDraftBody(e.target.value)}
                  rows={12}
                  maxAutoHeight={460}
                />
              </div>
            </div>
            <div className="mem-kb-edit-bar">
              <span className="mem-kb-edit-hint">
                {memLib.mode === "new" ? "保存后写入记忆文档。" : "保存后生成新版本并取代当前条目。"}
              </span>
              <div className="mem-kb-edit-actions">
                <SfButton
                  variant="secondary"
                  size="sm"
                  data-testid="aimem-cancel-btn"
                  disabled={memLib.saving}
                  onClick={() => memLib.cancelEdit()}
                >
                  取消
                </SfButton>
                <SfButton
                  variant="primary"
                  size="sm"
                  data-testid="aimem-save-btn"
                  disabled={memLib.saving}
                  onClick={() => void memLib.saveDraft()}
                >
                  {memLib.saving ? "保存中…" : "保存"}
                </SfButton>
              </div>
            </div>
          </>
        ) : targetMemory ? (
          <>
            <header className="mem-kb-doc-head">
              <div className="mem-kb-title-group">
                <h2 className="mem-kb-title" data-testid="aimem-title">
                  {targetMemory.title}
                </h2>
                <span className="mem-tag-pill">{targetMemory.category}</span>
              </div>
              <div className="mem-kb-head-actions">
                <div className="mem-aimem-switch-wrap" data-testid="aimem-ai-switch">
                  <SfSwitch
                    checked={targetMemory.aiVisible}
                    label="对 AI 可见"
                    loading={memLib.memoryBusyId === targetMemory.id}
                    disabled={memLib.memoryBusyId === targetMemory.id}
                    onChange={() => void memLib.toggleAiVisible(targetMemory.id)}
                  />
                </div>
                <SfButton
                  variant="secondary"
                  size="sm"
                  data-testid="aimem-edit-btn"
                  icon={<SfEditIcon size={16} />}
                  onClick={() => memLib.beginEdit(targetMemory.id)}
                >
                  编辑
                </SfButton>
              </div>
            </header>
            <div className="mem-aimem-meta">
              <span>范围：{memoryScopeLabel(targetMemory.scopeKind)}</span>
              <span>更新于 {formatDateTime(targetMemory.updatedAt ?? targetMemory.createdAt) || "未知"}</span>
              {targetMemory.tags.length > 0 ? (
                <span className="mem-tag-badges">
                  {targetMemory.tags.slice(0, 4).map((t) => (
                    <span key={t} className="mem-tag-pill">{t}</span>
                  ))}
                </span>
              ) : null}
            </div>
            <div className="mem-kb-scroll" data-testid="aimem-reader-scroll">
              <div className="mem-reader-col" data-testid="aimem-reader-body" data-memory-id={targetMemory.id}>
                {memLib.readerError ? (
                  <div className="mem-inline-error" role="alert" data-testid="aimem-reader-error">
                    <span>正文读取失败：{memLib.readerError}</span>
                    <SfButton variant="secondary" size="sm" onClick={() => void memLib.reloadReader()}>
                      重试
                    </SfButton>
                  </div>
                ) : memLib.readerLoading && !memLib.readerBody ? (
                  <div className="mem-origin-card" role="status" data-testid="aimem-reader-loading">
                    正在读取正文…
                  </div>
                ) : (memLib.readerBody || targetMemory.body).trim() === "" ? (
                  <p>这条记忆还没有正文，点「编辑」补充内容。</p>
                ) : (
                  <ComfortableMarkdown markdown={memLib.readerBody || targetMemory.body} />
                )}
              </div>
            </div>
            <div className="mem-kb-read-foot">
              <span>类型：{targetMemory.category}</span>
              <span>来源：{targetMemory.sessionName || memoryScopeLabel(targetMemory.scopeKind)}</span>
            </div>
          </>
        ) : (
          <div className="mem-aimem-empty-inner" data-testid="aimem-empty-state">
            <FocusCorners active inset={-4} />
            <div className="mem-empty-copy">
              <h2 className="mem-kb-title">
                {memLib.memoriesLoading ? "正在读取记忆…" : "还没有 AI 记忆"}
              </h2>
              {!memLib.memoriesLoading ? (
                <div className="mem-proposal-actions">
                  <SfButton
                    variant="primary"
                    data-testid="aimem-new-empty-btn"
                    icon={<SfPlusIcon size={16} />}
                    onClick={() => requestAiIntent({ kind: "new" })}
                  >
                    新建记忆
                  </SfButton>
                </div>
              ) : null}
            </div>
          </div>
        )}
      </section>
    );
  };

  if (library === "memories") {
    return (
      <div
        className="mem-kb-layout"
        data-testid="knowledge-lens"
        data-library="memories"
        data-dirty={memLib?.isDirty ? "true" : "false"}
      >
        <aside className="mem-section-card mem-kb-rail" aria-label="AI 记忆目录">
          {librarySwitch}
          {renderAiRail()}
        </aside>
        {renderAiMain()}
      </div>
    );
  }

  return (
    <div
      className="mem-kb-layout"
      data-testid="knowledge-lens"
      data-library="docs"
      data-dirty={isDirty ? "true" : "false"}
    >
      <aside className="mem-section-card mem-kb-rail" aria-label="知识文档目录">
        {librarySwitch}
        {docRail}
      </aside>
      {renderDocMain()}
      {renderDocSidePanel()}
      <KnowledgeToolsDialog
        open={toolsOpen && !guardDialogOpen}
        onClose={() => setToolsOpen(false)}
        vault={vault}
        themeMode={themeMode}
        initialTab={toolsTab}
        initialImportKind={toolsKind}
      />
    </div>
  );
}
