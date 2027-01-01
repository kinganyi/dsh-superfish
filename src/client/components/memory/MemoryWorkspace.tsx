/**
 * MemoryWorkspace —「记忆」一级入口的场景装配（不含全局壳顶栏）。
 * 四枚主标签：「知识记忆」｜「语料」｜「关系图谱」｜「密码与凭证」（默认首项知识记忆）。
 * - 记忆准入提案统一在「系统进化」审批；语料/图谱提案入口直接 `navigate({ type: "proposal" })`。
 * - 知识记忆内部双库：「知识文档」（vault_doc）与「AI 记忆」（mem_entries），共用离开草稿守卫。
 * - Live data only; deep links are seq-deduplicated and acknowledged only after opening.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfTabs } from "../ui/index.ts";
import { memoryTokensVars } from "./palette.ts";
import { resolvePalette } from "../../theme.ts";
import { useThemeStore } from "../../theme-store.ts";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import {
  MEMORY_LENS_TABS,
  type MemoryLensId,
  type MemoryNavTarget,
} from "./types.ts";
import { useMemoryCollection } from "./useMemoryCollection.ts";
import { useKnowledgeVault, type KnowledgeVault, type PendingKnowledgeAction } from "./useKnowledgeVault.ts";
import { useMemoryStyles } from "./styles.ts";
import { KnowledgeLens, type KnowledgeLibraryKind } from "./KnowledgeLens.tsx";
import { KnowledgeGuardDialog } from "./KnowledgeGuardDialog.tsx";
import { CorpusLens, type CorpusJumpTarget } from "./CorpusLens.tsx";
import { RelationGraphLens } from "./RelationGraphLens.tsx";
import { CredentialLens } from "./CredentialLens.tsx";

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
  return "knowledge";
}

export function MemoryWorkspace(props: MemoryWorkspaceProps): ReactElement {
  useMemoryStyles();
  const navigator = useSuperfishNavigator();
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

  const [activeLens, setActiveLens] = useState<MemoryLensId>(() => lensIdFromTab(props.initialLens ?? "knowledge"));
  const [knowledgeLibrary, setKnowledgeLibrary] = useState<KnowledgeLibraryKind>("docs");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [sidePanelOpen, setSidePanelOpen] = useState(false);
  const [corpusJump, setCorpusJump] = useState<CorpusJumpTarget | null>(null);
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

  /** Sequential single-modal guard: AI memory draft guard first, then document vault guard. */
  const runWithLeaveGuards = useCallback((proceed: () => void): void => {
    const runDocGuard = (): void => {
      const v = vaultRef.current;
      if (v?.isDirty) {
        v.requestKnowledgeAction({ kind: "external-leave", proceed });
      } else {
        proceed();
      }
    };
    if (collectionRef.current.hasDirtyDrafts) {
      setDraftGuardError(null);
      setDraftGuard({ proceed: runDocGuard });
      return;
    }
    runDocGuard();
  }, []);

  const handleLibraryChange = useCallback(
    (next: KnowledgeLibraryKind): void => {
      runWithLeaveGuards(() => {
        setKnowledgeLibrary(next);
      });
    },
    [runWithLeaveGuards],
  );

  const handleOpenMemory = useCallback(
    (memoryId: string): void => {
      runWithLeaveGuards(() => {
        setActiveLens("knowledge");
        setKnowledgeLibrary("memories");
        setSidePanelOpen(false);
        void collectionRef.current.revealMemory(memoryId).then((found) => {
          if (found) notify("已定位到这条记忆");
        });
      });
    },
    [notify, runWithLeaveGuards],
  );

  /** Proposal confirmation lives only in 系统进化 — deep-link straight to its triage queue. */
  const handleRevealProposal = useCallback(
    (proposalId: string): void => {
      setSidePanelOpen(false);
      navigator.navigate({ type: "proposal", proposalId });
    },
    [navigator],
  );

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
        const rawDocId = target.docId ?? "";
        const lib: KnowledgeLibraryKind =
          target.library ??
          (target.memoryId || target.entryId || rawDocId.startsWith("mem:") ? "memories" : "docs");
        setActiveLens("knowledge");
        setKnowledgeLibrary(lib);
        if (lib === "memories") {
          collectionRef.current.setCategory("全部");
          collectionRef.current.setScopeKind("all");
          if (target.query !== undefined) {
            collectionRef.current.setQuery(target.query);
            notify(target.query ? `已在 AI 记忆中筛选「${target.query}」` : "已切换到 AI 记忆");
          } else {
            const mid =
              target.memoryId ??
              (rawDocId.startsWith("mem:") ? rawDocId.slice(4) : undefined) ??
              target.entryId ??
              "";
            if (mid) {
              success = await collectionRef.current.revealMemory(mid);
              if (success) notify("已定位到这条记忆");
            } else {
              collectionRef.current.setQuery("");
              notify("已切换到知识记忆 · AI 记忆");
            }
          }
        } else {
          success = (await vaultRef.current?.applyNavReveal(target, { authorized: true })) ?? false;
          if (!target.docId && target.query === undefined) notify("已切换到知识记忆");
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
      // Acknowledge the shell target only after the target actually opened.
      if (success) onNavHandledRef.current?.(target.seq);
    },
    [notify],
  );

  const activeLensRef = useRef(activeLens);
  activeLensRef.current = activeLens;

  // External lens jump requests (legacy requestedLens prop) — guarded.
  const lastLensReqRef = useRef(props.requestedLens?.nonce ?? 0);
  useEffect(() => {
    if (!props.requestedLens) return;
    if (props.requestedLens.nonce === lastLensReqRef.current) return;
    lastLensReqRef.current = props.requestedLens.nonce;
    const target = props.requestedLens.id;
    if (target === activeLensRef.current) return;
    runWithLeaveGuards(() => {
      setActiveLens(target);
      setSidePanelOpen(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.requestedLens?.nonce]);

  // Shell deep links (`navTarget`) — seq-deduplicated, guarded, never re-fires on rerenders.
  const lastNavSeqRef = useRef<number | null>(null);
  useEffect(() => {
    const target = props.navTarget;
    if (!target) return;
    if (lastNavSeqRef.current === target.seq) return;
    lastNavSeqRef.current = target.seq;
    runWithLeaveGuards(() => {
      void applyNavTarget(target);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.navTarget?.seq]);

  // Host/topbar leave guard registration.
  useEffect(() => {
    const register = props.registerLeaveGuard;
    if (!register) return undefined;
    const dispose = register((proceed: () => void, reason?: string) => {
      const v = vaultRef.current;
      if ((v && v.isDirty) || collectionRef.current.hasDirtyDrafts) {
        if (reason) notify(reason);
        runWithLeaveGuards(proceed);
        return;
      }
      proceed();
    });
    return () => {
      if (typeof dispose === "function") dispose();
    };
  }, [props.registerLeaveGuard, notify, runWithLeaveGuards]);

  const handleLensTabChange = useCallback(
    (tabId: string) => {
      const next = lensIdFromTab(tabId);
      if (next === activeLens) return;
      runWithLeaveGuards(() => {
        setActiveLens(next);
        setSidePanelOpen(false);
        const label = MEMORY_LENS_TABS.find((t) => t.id === next)?.label ?? next;
        notify(`已切换到${label}`);
      });
    },
    [activeLens, notify, runWithLeaveGuards],
  );

  const handleOpenDocFromGraph = useCallback((docId: string) => {
    runWithLeaveGuards(() => {
      setSidePanelOpen(false);
      setActiveLens("knowledge");
      setKnowledgeLibrary("docs");
      void vaultRef.current?.applyNavReveal({ lens: "knowledge", library: "docs", docId, seq: 0 }, { authorized: true });
    });
  }, [runWithLeaveGuards]);

  const handleOpenProposalFromGraph = useCallback(
    (proposalId: string) => {
      setSidePanelOpen(false);
      navigator.navigate({ type: "proposal", proposalId });
    },
    [navigator],
  );

  const resolveDraftGuardContinue = useCallback((): void => {
    setDraftGuard(null);
    setDraftGuardError(null);
    notify("已继续编辑，未保存的修改已保留");
  }, [notify]);

  const resolveDraftGuardDiscard = useCallback((): void => {
    const pending = draftGuardRef.current;
    collectionRef.current.discardAllDrafts();
    setDraftGuard(null);
    setDraftGuardError(null);
    notify("已放弃未保存的修改");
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
      </div>

      <div className="mem-lens-body" data-side-panel={sidePanelOpen ? "open" : "closed"}>
        {activeLens === "knowledge" ? (
          <KnowledgeLens
            vault={vault}
            themeMode={resolvedTheme}
            hideSidePanels={vault.guardPresentation === "dialog"}
            onSidePanelChange={handleSidePanelChange}
            onStatus={notify}
            library={knowledgeLibrary}
            onLibraryChange={handleLibraryChange}
            memoryCollection={collection}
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
        docTitle="未保存的记忆修改"
        draftChars={collection.draftBody.replace(/\s/g, "").length}
        versionLabel="未保存草稿"
        themeMode={resolvedTheme}
        themeVars={themeVars}
        busy={draftGuardBusy}
        error={draftGuardError}
        title="有未保存的修改"
        description="当前记忆修改尚未保存，离开前请确认处理方式。"
        saveLabel="保存并离开"
        discardLabel="放弃并离开"
        continueLabel="继续编辑"
        onContinue={resolveDraftGuardContinue}
        onSave={() => void resolveDraftGuardSave()}
        onDiscard={resolveDraftGuardDiscard}
      />
    </div>
  );
}
