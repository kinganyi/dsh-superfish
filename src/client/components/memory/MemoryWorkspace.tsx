/**
 * MemoryWorkspace —「记忆」一级入口的场景组件总装配（不含全局壳顶栏）。
 * 五枚主标签：「记忆」｜「知识库」｜「语料」｜「关系图谱」｜「密码与凭证」。
 * Live data only: memories, admission proposals, knowledge vault, corpus search, knowledge graph.
 * Owns lifted KnowledgeVault + memory edit drafts; every leave action funnels through a single
 * stacked guard (one modal at a time). Deep links are seq-deduplicated and acknowledged only after
 * the target has actually opened.
 * The credential lens is mounted only while active (and while the shell is active); it is never
 * kept alive, so plaintext/decrypted state is dropped on every lens switch.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfTabs } from "../ui/index.ts";
import { memoryTokensVars } from "./palette.ts";
import { resolvePalette } from "../../theme.ts";
import { useThemeStore } from "../../theme-store.ts";
import {
  MEMORY_LENS_TABS,
  type MemoryLensId,
  type MemoryNavTarget,
} from "./types.ts";
import { useMemoryCollection } from "./useMemoryCollection.ts";
import { useKnowledgeVault, type KnowledgeVault, type PendingKnowledgeAction } from "./useKnowledgeVault.ts";
import { useMemoryStyles } from "./styles.ts";
import { MemoryLens } from "./MemoryLens.tsx";
import { KnowledgeLens } from "./KnowledgeLens.tsx";
import { KnowledgeGuardDialog } from "./KnowledgeGuardDialog.tsx";
import { CorpusLens, type CorpusJumpTarget } from "./CorpusLens.tsx";
import { RelationGraphLens } from "./RelationGraphLens.tsx";
import { CredentialLens } from "./CredentialLens.tsx";
import { StarGlyph } from "./ArtFrame.tsx";

export type { MemoryNavTarget } from "./types.ts";

export interface MemoryWorkspaceProps {
  readonly themeMode?: "light" | "dark";
  readonly initialLens?: MemoryLensId;
  readonly requestedLens?: { readonly id: MemoryLensId; readonly nonce: number };
  readonly onThemeModeChange?: (mode: "light" | "dark") => void;
  readonly className?: string;
  /** Pause background refresh when hidden by the shell (never unmount drafts). */
  readonly isActive?: boolean;
  /** Open a real host session (sessionUid or host session id handled by shell). */
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onOpenSettings?: (section?: string, anchor?: string) => void;
  readonly navTarget?: MemoryNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
  readonly registerLeaveGuard?: (guard: (proceed: () => void, reason?: string) => void) => () => void;
  /** Override the private footer receipt lifetime (ms); defaults to MEMORY_STATUS_TTL_MS. */
  readonly statusTtlMs?: number;
}

const DRAFT_GUARD_ACTION: PendingKnowledgeAction = { kind: "external-leave", proceed: () => undefined };

/** Private transient status receipt in the memory footer: auto-clears; errors stay dismissible. */
export const MEMORY_STATUS_TTL_MS = 6000;

function lensIdFromTab(id: string): MemoryLensId {
  if (id === "knowledge" || id === "corpus" || id === "graph" || id === "credentials") return id;
  return "memory";
}

export function MemoryWorkspace(props: MemoryWorkspaceProps): ReactElement {
  useMemoryStyles();
  // Memory surfaces consume the shared store-resolved tokens (including the
  // session-only custom preview and paperGrain); no local palette is baked here.
  const themeState = useThemeStore();
  const resolvedTheme: "light" | "dark" =
    props.themeMode ??
    (themeState.themeMode === "dark" || (themeState.themeMode === "auto" && themeState.hostDark) ? "dark" : "light");
  const tokens = useMemo(
    () => resolvePalette(resolvedTheme, resolvedTheme === "dark", themeState.previewPref ?? themeState.pref),
    [resolvedTheme, themeState.previewPref, themeState.pref],
  );
  const themeVars = useMemo(() => memoryTokensVars(tokens), [tokens]);
  const rootStyle = useMemo(() => ({ ...themeVars, backgroundImage: "var(--folio-fibre)" }), [themeVars]);

  const [activeLens, setActiveLens] = useState<MemoryLensId>(props.initialLens ?? "memory");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [sidePanelOpen, setSidePanelOpen] = useState(false);
  const [corpusJump, setCorpusJump] = useState<CorpusJumpTarget | null>(null);
  const [focusProposalId, setFocusProposalId] = useState<string | null>(null);
  const [draftGuard, setDraftGuard] = useState<{ readonly proceed: () => void } | null>(null);
  const [draftGuardBusy, setDraftGuardBusy] = useState(false);
  const [draftGuardError, setDraftGuardError] = useState<string | null>(null);
  const jumpNonceRef = useRef(0);
  const onNavHandledRef = useRef(props.onNavTargetHandled);
  onNavHandledRef.current = props.onNavTargetHandled;
  const draftGuardRef = useRef(draftGuard);
  draftGuardRef.current = draftGuard;

  const notify = useCallback((message: string) => {
    setStatusMsg(message);
  }, []);
  const statusTtlMs = typeof props.statusTtlMs === "number" && props.statusTtlMs > 0 ? props.statusTtlMs : MEMORY_STATUS_TTL_MS;

  useEffect(() => {
    if (!statusMsg) return undefined;
    const timer = setTimeout(() => {
      setStatusMsg((current) => (current === statusMsg ? "" : current));
    }, statusTtlMs);
    return () => clearTimeout(timer);
  }, [statusMsg, statusTtlMs]);

  const handleSidePanelChange = useCallback((open: boolean) => {
    setSidePanelOpen(open);
  }, []);

  const isActive = props.isActive !== false;
  const collection = useMemoryCollection(notify, { isActive });
  const collectionRef = useRef(collection);
  collectionRef.current = collection;
  const vaultRef = useRef<KnowledgeVault | null>(null);
  const activeLensRef = useRef(activeLens);
  activeLensRef.current = activeLens;

  const handleProposalFocusHandled = useCallback(() => {
    setFocusProposalId(null);
  }, []);

  /** Single-layer guard for unsaved memory-body / proposal-inline-edit drafts. */
  const requestMemoryDraftLeave = useCallback((proceed: () => void, includeWhenNotMemory = false): void => {
    const dirty = collectionRef.current.hasDirtyDrafts;
    const onMemory = activeLensRef.current === "memory";
    if (dirty && (onMemory || includeWhenNotMemory)) {
      setDraftGuardError(null);
      setDraftGuard({ proceed });
      return;
    }
    proceed();
  }, []);

  const handleOpenMemory = useCallback((memoryId: string): void => {
    setActiveLens("memory");
    setSidePanelOpen(false);
    void collectionRef.current.revealMemory(memoryId).then((found) => {
      if (found) notify("已定位到这条记忆");
    });
  }, [notify]);

  const handleRevealProposal = useCallback((proposalId: string): void => {
    setActiveLens("memory");
    setSidePanelOpen(false);
    setFocusProposalId(proposalId);
    void collectionRef.current.refresh().then(() => {
      notify("已摘录为待确认的记忆提案，请在提案列表里确认收下");
    });
  }, [notify]);

  const handleExecuteExternal = useCallback(
    (action: PendingKnowledgeAction): void => {
      if (action.kind === "leave-lens") {
        setActiveLens(action.targetLens);
        setSidePanelOpen(false);
        const label = MEMORY_LENS_TABS.find((t) => t.id === action.targetLens)?.label ?? action.targetLens;
        notify(`已切换到${label}`);
        return;
      }
      if (action.kind === "open-memory") {
        handleOpenMemory(action.memoryId);
        return;
      }
      if (action.kind === "open-corpus") {
        jumpNonceRef.current += 1;
        setCorpusJump({ segmentId: action.segmentId, query: action.query, nonce: jumpNonceRef.current });
        setActiveLens("corpus");
        setSidePanelOpen(false);
        notify(action.query ? `已在语料中检索「${action.query}」` : "已定位到这段原话并展开上下文");
        return;
      }
      if (action.kind === "external-leave") {
        action.proceed();
      }
    },
    [handleOpenMemory, notify],
  );

  const vault = useKnowledgeVault({ onNotify: notify, onExecuteExternal: handleExecuteExternal, isActive });
  vaultRef.current = vault;

  const applyNavTarget = useCallback(
    async (target: MemoryNavTarget): Promise<void> => {
      setSidePanelOpen(false);
      let success = true;
      if (target.lens === "knowledge") {
        setActiveLens("knowledge");
        success = (await vaultRef.current?.applyNavReveal(target, { authorized: true })) ?? false;
      } else if (target.lens === "memory") {
        setActiveLens("memory");
        collectionRef.current.setCategory("全部");
        if (target.query !== undefined) {
          collectionRef.current.setQuery(target.query);
          collectionRef.current.setCategory("全部");
          notify(`已在记忆中筛选「${target.query}」`);
        } else if (target.entryId) {
          collectionRef.current.setQuery("");
          success = await collectionRef.current.revealMemory(target.entryId);
          if (success) notify("已定位到这条记忆");
        } else {
          notify("已切换到记忆");
        }
      } else if (target.lens === "corpus") {
        setActiveLens("corpus");
        jumpNonceRef.current += 1;
        setCorpusJump({ query: target.query, nonce: jumpNonceRef.current });
        notify(target.query !== undefined ? `已在语料中检索「${target.query}」` : "已切换到语料");
      } else if (target.lens === "credentials") {
        setActiveLens("credentials");
        notify("已切换到密码与凭证");
      } else {
        setActiveLens("graph");
        notify("已切换到关系图谱");
      }
      // Acknowledge the shell target only after the target actually opened; a missing doc/memory
      // or a cancelled/failed guard leaves the deep link un-cleared and shows a non-blocking notice.
      if (success) onNavHandledRef.current?.(target.seq);
    },
    [notify],
  );

  // External lens jump requests (legacy requestedLens prop) — guarded (memory drafts included).
  const lastLensReqRef = useRef(props.requestedLens?.nonce ?? 0);
  useEffect(() => {
    if (!props.requestedLens) return;
    if (props.requestedLens.nonce === lastLensReqRef.current) return;
    lastLensReqRef.current = props.requestedLens.nonce;
    const target = props.requestedLens.id;
    if (target === activeLensRef.current) return;
    const proceed = (): void => {
      vaultRef.current?.requestKnowledgeAction({ kind: "leave-lens", targetLens: target });
    };
    requestMemoryDraftLeave(proceed, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.requestedLens?.nonce]);

  // Shell deep links (`navTarget`) — seq-deduplicated, guarded, never re-fires on rerenders.
  const lastNavSeqRef = useRef<number | null>(null);
  useEffect(() => {
    const target = props.navTarget;
    if (!target) return;
    if (lastNavSeqRef.current === target.seq) return;
    lastNavSeqRef.current = target.seq;
    const proceed = (): void => {
      vaultRef.current?.requestKnowledgeAction({
        kind: "external-leave",
        reason: "这篇文档还有没保存的修改，请先选择怎么处理",
        proceed: () => {
          void applyNavTarget(target);
        },
      });
    };
    if (activeLensRef.current === "memory" && target.lens !== "memory" && collectionRef.current.hasDirtyDrafts) {
      setDraftGuardError(null);
      setDraftGuard({ proceed });
    } else {
      proceed();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.navTarget?.seq]);

  // Host/topbar leave guard registration.
  useEffect(() => {
    const register = props.registerLeaveGuard;
    if (!register) return undefined;
    const dispose = register((proceed: () => void, reason?: string) => {
      const v = vaultRef.current;
      if (v && v.isDirty) {
        if (reason) notify(reason);
        v.requestKnowledgeAction({ kind: "external-leave", proceed });
        return;
      }
      if (collectionRef.current.hasDirtyDrafts) {
        if (reason) notify(reason);
        setDraftGuardError(null);
        setDraftGuard({ proceed });
        return;
      }
      proceed();
    });
    return () => {
      if (typeof dispose === "function") dispose();
    };
  }, [props.registerLeaveGuard, notify]);

  const handleLensTabChange = useCallback(
    (tabId: string) => {
      const next = lensIdFromTab(tabId);
      if (next === activeLens) return;
      const proceed = (): void => {
        vaultRef.current?.requestKnowledgeAction({ kind: "leave-lens", targetLens: next });
      };
      requestMemoryDraftLeave(proceed, false);
    },
    [activeLens, requestMemoryDraftLeave],
  );

  const handleOpenDocFromGraph = useCallback((docId: string) => {
    vaultRef.current?.requestKnowledgeAction({
      kind: "external-leave",
      proceed: () => {
        setSidePanelOpen(false);
        setActiveLens("knowledge");
        void vaultRef.current?.applyNavReveal({ lens: "knowledge", docId, seq: 0 }, { authorized: true });
      },
    });
  }, []);

  const handleOpenProposalFromGraph = useCallback((proposalId: string) => {
    const proceed = (): void => {
      setSidePanelOpen(false);
      setActiveLens("memory");
      setFocusProposalId(proposalId);
      void collectionRef.current.refresh().then(() => {
        notify("已切到待确认提案");
      });
    };
    const v = vaultRef.current;
    if (v && v.isDirty) {
      v.requestKnowledgeAction({ kind: "external-leave", proceed });
    } else {
      proceed();
    }
  }, [notify]);

  const resolveDraftGuardContinue = useCallback((): void => {
    setDraftGuard(null);
    setDraftGuardError(null);
    notify("已继续编辑，未保存的草稿已保留");
  }, [notify]);

  const resolveDraftGuardDiscard = useCallback((): void => {
    const pending = draftGuardRef.current;
    collectionRef.current.discardAllDrafts();
    setDraftGuard(null);
    setDraftGuardError(null);
    notify("已放弃未保存的草稿");
    pending?.proceed();
  }, [notify]);

  const resolveDraftGuardSave = useCallback(async (): Promise<void> => {
    if (draftGuardBusy) return;
    setDraftGuardBusy(true);
    setDraftGuardError(null);
    const ok = await collectionRef.current.saveAllDrafts();
    setDraftGuardBusy(false);
    if (ok) {
      const pending = draftGuardRef.current;
      setDraftGuard(null);
      setDraftGuardError(null);
      notify("已保存未保存的草稿");
      pending?.proceed();
    } else {
      setDraftGuardError(collectionRef.current.lastActionError() ?? "保存失败，草稿已保留，请重试");
    }
  }, [draftGuardBusy, notify]);

  const lensTabs = useMemo(() => MEMORY_LENS_TABS.map((t) => ({ id: t.id, label: t.label })), []);
  const knowledgeGuardOpen = vault.guardPresentation === "dialog" && draftGuard === null;

  return (
    <div
      className={["sf-root", "sf-surface-scope", "mem-workspace", props.className].filter(Boolean).join(" ")}
      data-theme={resolvedTheme}
      data-lens={activeLens}
      data-side-panel={sidePanelOpen ? "open" : "closed"}
      data-testid="memory-workspace"
      style={rootStyle}
    >
      <div className="mem-wash" aria-hidden="true">
        <div className="mem-wash-ring" />
      </div>

      <div className="mem-lens-toolbar">
        <div className="mem-lens-tabs" data-testid="memory-lens-tabs">
          <SfTabs
            tabs={lensTabs}
            activeId={activeLens}
            onChange={handleLensTabChange}
            ariaLabel="记忆分区视图"
            variant="pill"
          />
        </div>
        {activeLens === "memory" ? (
          <div className="mem-toolbar-meta" data-testid="lens-summary">
            <span className="mem-toolbar-star"><StarGlyph size={16} /></span>
            <span>{`共 ${collection.activeCount} 条记忆 · ${collection.pendingCount} 条待确认`}</span>
          </div>
        ) : activeLens === "credentials" ? (
          <div className="mem-toolbar-meta" data-testid="credential-toolbar-meta">
            <span className="mem-toolbar-star"><StarGlyph size={16} /></span>
            <span>凭据列表仅含元信息</span>
          </div>
        ) : null}
      </div>

      <div className="mem-lens-body" data-side-panel={sidePanelOpen ? "open" : "closed"}>
        {activeLens === "memory" ? (
          <MemoryLens
            collection={collection}
            onSidePanelChange={handleSidePanelChange}
            onStatus={notify}
            openSession={props.openSession}
            focusProposalId={focusProposalId}
            onProposalFocusHandled={handleProposalFocusHandled}
          />
        ) : activeLens === "knowledge" ? (
          <KnowledgeLens
            vault={vault}
            themeMode={resolvedTheme}
            hideSidePanels={vault.guardPresentation === "dialog"}
            onSidePanelChange={handleSidePanelChange}
            onStatus={notify}
          />
        ) : activeLens === "corpus" ? (
          <CorpusLens
            onOpenMemory={handleOpenMemory}
            onRevealProposal={handleRevealProposal}
            onJumpHandled={() => setCorpusJump(null)}
            jumpTarget={corpusJump}
            onSidePanelChange={handleSidePanelChange}
            onStatus={notify}
          />
        ) : activeLens === "credentials" ? (
          isActive ? <CredentialLens /> : null
        ) : (
          <RelationGraphLens
            onOpenMemory={handleOpenMemory}
            onOpenDoc={handleOpenDocFromGraph}
            onOpenProposal={handleOpenProposalFromGraph}
            onStatus={notify}
            themeMode={resolvedTheme}
          />
        )}
      </div>

      <footer className="mem-status-line" aria-label="状态回执">
        <span className="mem-status-text" data-testid="workspace-status" role="status">{statusMsg}</span>
        {collection.lastAccepted ? (
          <button
            type="button"
            className="mem-status-action"
            data-testid="status-view-accepted"
            onClick={() => {
              const just = collection.lastAccepted;
              if (!just) return;
              // Really switch back to the memory lens and close the covering side panel BEFORE
              // locating the entry. Only a successful reveal emits the located receipt; a missing
              // memory keeps revealMemory's own honest "未找到这条记忆" notice instead.
              setActiveLens("memory");
              setSidePanelOpen(false);
              void collection.revealMemory(just.memoryId).then((found) => {
                if (found) notify(`已定位到刚收进的记忆：${just.title}`);
              });
            }}
          >
            查看刚收进的记忆
          </button>
        ) : null}
      </footer>

      <KnowledgeGuardDialog
        open={knowledgeGuardOpen}
        action={vault.pendingAction}
        docTitle={vault.draftTitle || vault.currentDoc?.title || "未命名文档"}
        draftChars={vault.draftBody.replace(/\s/g, "").length}
        versionLabel={vault.versionChipText || "尚未保存"}
        themeMode={resolvedTheme}
        themeVars={themeVars}
        busy={vault.saving}
        error={vault.saveError}
        onContinue={() => void vault.resolveGuard("continue")}
        onSave={() => void vault.resolveGuard("save")}
        onDiscard={() => void vault.resolveGuard("discard")}
      />

      <KnowledgeGuardDialog
        open={draftGuard !== null && vault.guardPresentation !== "dialog"}
        action={DRAFT_GUARD_ACTION}
        docTitle="未保存的草稿"
        draftChars={collection.selectedMemory?.body.length ?? 0}
        versionLabel="未保存草稿"
        themeMode={resolvedTheme}
        themeVars={themeVars}
        busy={draftGuardBusy}
        error={draftGuardError}
        title="还有未保存的草稿"
        description="当前有未保存的记忆正文或提案修改，离开后会丢失。可以先保存，或确认放弃后再离开。"
        listItems={[
          { title: "保存并离开", text: "先把当前草稿写入后端，成功后再继续。" },
          { title: "放弃修改并离开", text: "丢弃这些未保存的修改。" },
          { title: "继续编辑", text: "留在原处，草稿原样保留（按 Esc 同此选项）。" },
        ]}
        saveLabel="保存并离开"
        discardLabel="放弃修改并离开"
        continueLabel="继续编辑"
        onContinue={resolveDraftGuardContinue}
        onSave={() => void resolveDraftGuardSave()}
        onDiscard={resolveDraftGuardDiscard}
      />
    </div>
  );
}
