/**
 * Lens ②「知识库」— controlled view over live `KnowledgeVault` (state lifted to MemoryWorkspace).
 * Real tree from `/vault/docs`, reader/editor via `/n1/knowledge/items/doc:<id>` with sha256 lock,
 * real version history + restore, real reconcile, and one-layer tools dialog.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  SfButton,
  SfChevronDownIcon,
  SfChevronRightIcon,
  SfFileIcon,
  SfFolderIcon,
  SfInput,
  SfLinkIcon,
  SfPlusIcon,
  SfTabs,
  SfTextarea,
} from "../ui/index.ts";
import { FocusCorners, InspectionPanel } from "../scenes/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { UI_RESHAPE_ART_URLS } from "../../agent/home/portrait/assets/manifest.ts";
import { ArtFrame } from "./ArtFrame.tsx";
import type { KnowledgeVault } from "./useKnowledgeVault.ts";
import { KnowledgeToolsDialog, type ToolsImportKind } from "./KnowledgeToolsDialog.tsx";
import { formatDateTime } from "./memoryLiveMappers.ts";

export interface KnowledgeLensProps {
  readonly vault: KnowledgeVault;
  readonly themeMode: "light" | "dark";
  readonly hideSidePanels: boolean;
  readonly onSidePanelChange: (open: boolean) => void;
  readonly onStatus: (message: string) => void;
}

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

export function KnowledgeLens(props: KnowledgeLensProps): ReactElement {
  const { vault, onSidePanelChange, onStatus, themeMode, hideSidePanels } = props;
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
  const importAnchorRef = useRef<HTMLDivElement | null>(null);
  const toolsMenuRef = useRef<HTMLDivElement | null>(null);
  const readerColRef = useRef<HTMLDivElement | null>(null);
  const lastRevealNonceRef = useRef(0);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sidePanelShown = versionOpen && !hideSidePanels && !toolsOpen;
  const guardDialogOpen = vault.guardPresentation === "dialog";

  // Keep at most one modal: when an external leave/new-doc triggers the top-level guard,
  // collapse the one-layer tools dialog underneath it.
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
      highlightTimerRef.current = setTimeout(() => setHighlightBlock(null), 2600);
      try {
        const el = readerColRef.current?.querySelector<HTMLElement>(`[data-block-index="${idx}"]`);
        if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
      } catch {
        /* jsdom */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vault.revealSignal?.nonce, currentDoc?.id]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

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

  const q = vault.knowledgeQuery.trim().toLowerCase();
  const folderGroups = useMemo(() => {
    return vault.folders
      .map((folder) => {
        const docs = vault.docs.filter((d) => {
          if (d.folderId !== folder.id) return false;
          if (!q) return true;
          const hay = `${d.title} ${d.relPath ?? d.sourceLink ?? ""}`.toLowerCase();
          return hay.includes(q);
        });
        return { folder, docs };
      })
      .filter((g) => (q ? g.docs.length > 0 : true));
  }, [vault.folders, vault.docs, q]);

  const visibleDocCount = folderGroups.reduce((sum, g) => sum + g.docs.length, 0);

  const historyVersions = useMemo(() => {
    if (!currentDoc) return [];
    return [...vault.versions].sort((a, b) => b.version - a.version);
  }, [vault.versions, currentDoc]);

  /* ----------------------------- empty / loading ----------------------------- */

  const rail = (
    <aside className="mem-section-card mem-kb-rail" aria-label="书架目录轨">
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
          className="mem-cluster-search"
          data-testid="kb-doc-search"
          aria-label="搜索知识库文档"
          placeholder="搜索文档标题或路径"
          value={vault.knowledgeQuery}
          onChange={(e) => vault.setKnowledgeQuery(e.target.value)}
        />
      </div>

      <div className="mem-kb-tree" data-testid="kb-tree" role="tree" aria-label="知识库文档树">
        {vault.loading && vault.docs.length === 0 ? (
          <div className="mem-kb-note" role="status">
            正在读取书架…
          </div>
        ) : vault.docs.length === 0 ? (
          <div className="mem-kb-note" data-testid="kb-tree-empty" role="status">
            {q ? "没有匹配的文档" : "书架还是空的，点「新建文档」写下第一篇。"}
          </div>
        ) : visibleDocCount === 0 ? (
          <div className="mem-kb-note" data-testid="kb-tree-empty" role="status">
            没有匹配「{vault.knowledgeQuery.trim()}」的文档
          </div>
        ) : (
          folderGroups.map(({ folder, docs }) => {
            const expanded = vault.expandedFolders.includes(folder.id) || q.length > 0;
            return (
              <div key={folder.id} role="none">
                <button
                  type="button"
                  className="mem-tree-folder"
                  role="treeitem"
                  aria-expanded={expanded}
                  data-testid={`kb-folder-${folder.id}`}
                  onClick={() => vault.toggleFolder(folder.id)}
                >
                  {expanded ? <SfChevronDownIcon size={16} /> : <SfChevronRightIcon size={16} />}
                  <SfFolderIcon size={16} />
                  <span>{folder.name}</span>
                </button>
                {expanded ? (
                  <div className="mem-tree-children" role="group">
                    {docs.length === 0 ? (
                      <div className="mem-kb-note mem-kb-folder-empty">这个目录还没有文档</div>
                    ) : (
                      docs.map((doc) => {
                        const active = doc.id === currentDoc?.id;
                        const shownTitle =
                          active && isDirty && mode === "edit" ? vault.draftTitle || "未命名文档" : doc.title;
                        return (
                          <button
                            key={doc.id}
                            type="button"
                            role="treeitem"
                            className="mem-tree-doc"
                            data-active={active ? "true" : "false"}
                            aria-selected={active}
                            data-unsaved={doc.unsavedNew ? "true" : "false"}
                            data-testid={`kb-doc-${doc.id}`}
                            onClick={() => vault.requestKnowledgeAction({ kind: "select-doc", docId: doc.id })}
                          >
                            <SfFileIcon size={16} />
                            <span>{shownTitle}</span>
                            {doc.unsavedNew ? <span className="mem-tree-draft-tag">草稿</span> : null}
                          </button>
                        );
                      })
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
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
    </aside>
  );

  if (!currentDoc) {
    return (
      <div className="mem-kb-layout" data-testid="knowledge-lens" data-dirty="false">
        {rail}
        {vault.loading ? (
          <section className="mem-section-card mem-kb-doc-card" data-testid="kb-loading">
            <SfLoading scene="memory" variant="block" label="正在翻开书架…" delayMs={120} testId="kb-loading-view" />
          </section>
        ) : vault.loadError ? (
          <section className="mem-section-card mem-kb-doc-card" role="alert" data-testid="kb-load-error">
            <h2 className="mem-kb-title">书架暂时没有读出来</h2>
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
              <h2 className="mem-kb-title">书架上还没有文档</h2>
              <p className="mem-kb-edit-hint">新建第一篇文档，或者导入整理好的 Markdown 手记与规范，按自己的节奏慢慢写。</p>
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

  const blocks = currentDoc.content.split(/\n\n+/);
  // 正文配图只认内置枚举 artworkV1 / artworkV2（白名单），与正文分段数量/位置解耦：
  // 仅一段、标题+单段、空正文以及多段文档都按有效 figureAsset 展示配图；图注为空/缺省时不渲染 figcaption。
  const figureAsset =
    currentDoc.figureAsset === "artworkV1" || currentDoc.figureAsset === "artworkV2"
      ? currentDoc.figureAsset
      : undefined;
  const figureCaption = currentDoc.figureCaption?.trim() ? currentDoc.figureCaption.trim() : undefined;
  // 多段文档仍保留“第二段之后”的既有配图位置；单段文档落在唯一段落之后；空正文落在空态提示之后。
  const figureBlockIndex = blocks.length > 1 ? 1 : 0;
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
    <div className="mem-kb-layout" data-testid="knowledge-lens" data-dirty={isDirty ? "true" : "false"}>
      {rail}

      {/* Main reader / editor paper */}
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
                <span>当前草稿已保留；如果直接保存会走版本冲突提示，也可以加载最新内容覆盖当前草稿。</span>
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
                  <span>你的修改还保留在编辑框里；可以先复制草稿，再加载最新内容。</span>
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
                  <strong>当前编辑器里是脱敏后的查阅文本。</strong>
                  <span>请重新加载原文底稿后再编辑保存，避免把带星号的脱敏稿写回文档。</span>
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
                    知道了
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
                    <p>这篇文档还没有正文，切到「编辑」写下第一段吧。</p>
                    {docFigure}
                  </>
                ) : (
                  blocks.map((block, idx) => {
                    const trimmed = block.trim();
                    const node = trimmed.startsWith("## ") ? (
                      <h2>{trimmed.slice(3)}</h2>
                    ) : trimmed.startsWith("> ") ? (
                      <blockquote>{trimmed.slice(2)}</blockquote>
                    ) : (
                      <p>{trimmed}</p>
                    );
                    return (
                      <div
                        key={`blk-${idx}`}
                        data-block-index={idx}
                        className={highlightBlock === idx ? "mem-kb-block mem-reveal-hit" : "mem-kb-block"}
                      >
                        {node}
                        {idx === figureBlockIndex ? docFigure : null}
                      </div>
                    );
                  })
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
                placeholder="在这里写下正文，段落之间空一行；「## 」开头会成为小标题。"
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
                ? "临时草稿尚未保存，点「取消修改」会自动移出目录；点「保存」才会写进知识库。"
                : "正文编辑会保留原标题与属性；点「保存」才会写入知识库。"}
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
              <span data-testid="kb-readonly-note">这篇文档的磁盘文件缺失或正在变化，暂时只能阅读，无法编辑正文。</span>
            ) : null}
          </div>
        )}
      </section>

      {sidePanelShown ? (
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
                <div className="mem-origin-card">这篇文档还没有保存过，保存后才会产生第一个版本。</div>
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
                            恢复 v{v.version} 会以旧内容生成一个新版本，当前版本内容不会丢失。
                            {vault.isDirty ? "当前有未保存的草稿，恢复后将覆盖当前未保存的修改。" : ""}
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
                        <div className="mem-origin-card mem-version-preview" data-testid={`kb-version-preview-${v.version}`}>
                          {contentState?.loading
                            ? "正在读取这个版本的内容…"
                            : contentState?.error
                              ? `读取失败：${contentState.error}`
                              : contentState?.content ?? ""}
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
              <div className="mem-origin-card">
                当前版本不提供独立的在线来源链接字段；如果文档之间存在断链，可以在「整理与治理」里查看断链清单并修复。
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
      ) : null}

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
