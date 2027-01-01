/**
 * Lifted knowledge-vault state & unified leave-guard state machine — real backend data.
 * Reads `/vault/docs` + `/n1/knowledge/items/doc:<id>`:
 *   - read view uses the masked `bodyMarkdown`
 *   - editor draft uses the lossless `editBodyMarkdown` (never the masked reader copy)
 *   - saves via PUT with sha256 optimistic lock; creates via POST `/n1/knowledge/docs`
 * A baseline snapshot drives dirty detection so a clean editor syncs to externally refreshed
 * content, while a dirty editor keeps its old sha256 (real conflict) and gets a non-blocking
 * external-update notice. Zero sandbox seed docs.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createVaultDoc,
  errorCodeOf,
  errorMessageOf,
  getReaderItem,
  getVaultVersionContent,
  getVaultVersions,
  listMissingDocs,
  listVaultDocs,
  reconcileStorage,
  restoreVaultVersion,
  updateReaderItem,
} from "./liveMemoryApi.ts";
import {
  applyReaderItemToDoc,
  ancestorFolderPaths,
  buildVaultTree,
  buildUniqueRelPath,
  dirnameOfRelPath,
  flattenVaultFolders,
  folderIdFromDir,
  mapVaultSummaryList,
  mapVersionItem,
} from "./memoryLiveMappers.ts";
import type {
  DocVersionEntry,
  KnowledgeDoc,
  MemoryLensId,
  MemoryNavTarget,
  VaultFolder,
  VaultFolderNode,
} from "./types.ts";

export type PendingKnowledgeAction =
  | { readonly kind: "select-doc"; readonly docId: string }
  | { readonly kind: "mode"; readonly mode: "read" | "edit" }
  | { readonly kind: "new-doc" }
  | { readonly kind: "leave-lens"; readonly targetLens: MemoryLensId }
  | { readonly kind: "open-memory"; readonly memoryId: string }
  | { readonly kind: "open-corpus"; readonly segmentId?: string; readonly query?: string }
  | { readonly kind: "external-leave"; readonly proceed: () => void; readonly reason?: string };

export type GuardChoice = "continue" | "save" | "discard";

export interface DocRevealSignal {
  readonly docId: string;
  readonly version?: number;
  readonly line?: number;
  readonly query?: string;
  readonly nonce: number;
}

export interface VersionContentView {
  readonly loading: boolean;
  readonly content?: string;
  readonly error?: string;
}

export interface ExternalUpdateNotice {
  readonly docId: string;
  readonly incomingVersion?: number;
}

export interface KnowledgeVaultOptions {
  readonly onNotify: (message: string) => void;
  readonly onExecuteExternal: (action: PendingKnowledgeAction) => void;
  readonly isActive?: boolean;
}

export interface KnowledgeVault {
  readonly docs: readonly KnowledgeDoc[];
  readonly folders: readonly VaultFolder[];
  readonly folderTree: VaultFolderNode;
  readonly currentDoc: KnowledgeDoc | null;
  readonly selectedDocId: string;
  readonly mode: "read" | "edit";
  readonly draftTitle: string;
  readonly draftBody: string;
  readonly isDirty: boolean;
  readonly justSaved: boolean;
  readonly saveStatusText: string;
  readonly versionChipText: string;
  readonly expandedFolders: readonly string[];
  readonly pendingAction: PendingKnowledgeAction | null;
  readonly guardPresentation: "inline" | "dialog" | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  readonly docLoading: boolean;
  readonly docError: string | null;
  readonly saving: boolean;
  readonly saveError: string | null;
  readonly saveErrorCode: string | null;
  readonly externalUpdate: ExternalUpdateNotice | null;
  readonly versions: readonly DocVersionEntry[];
  readonly versionsLoading: boolean;
  readonly versionsError: string | null;
  readonly versionContents: Readonly<Record<number, VersionContentView>>;
  readonly restoringVersion: number | null;
  readonly knowledgeQuery: string;
  readonly revealSignal: DocRevealSignal | null;
  readonly setDraftTitle: (v: string) => void;
  readonly setDraftBody: (v: string) => void;
  readonly setKnowledgeQuery: (v: string) => void;
  readonly clearSaveError: () => void;
  readonly dismissExternalUpdate: () => void;
  readonly toggleFolder: (folderId: string) => void;
  readonly requestKnowledgeAction: (action: PendingKnowledgeAction) => void;
  readonly resolveGuard: (choice: GuardChoice) => Promise<void>;
  readonly saveCurrentDoc: () => Promise<boolean>;
  readonly cancelEdit: () => void;
  readonly refreshDocs: (preferDocId?: string) => Promise<KnowledgeDoc[]>;
  readonly reloadCurrentDocFromServer: () => Promise<boolean>;
  readonly loadVersions: () => Promise<void>;
  readonly loadVersionContent: (version: number) => Promise<void>;
  readonly restoreVersion: (version: number) => Promise<boolean>;
  readonly runReconcile: () => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly adoptDraftText: (text: string, title?: string) => void;
  readonly openDocById: (
    docId: string,
    reveal?: { readonly version?: number; readonly line?: number },
    options?: { readonly authorized?: boolean },
  ) => Promise<boolean>;
  readonly applyNavReveal: (
    target: MemoryNavTarget,
    options?: { readonly authorized?: boolean },
  ) => Promise<boolean>;
}

interface DraftBaseline {
  readonly docId: string;
  readonly title: string;
  readonly body: string;
}

function stripDocPrefix(rawId: string): string {
  return rawId.startsWith("doc:") ? rawId.slice(4) : rawId;
}

function editTextOf(doc: KnowledgeDoc): string {
  return doc.editContent ?? doc.content;
}

/** Every non-root folder path from top level down to `dir` (`a/b` -> `["a", "a/b"]`). */
function folderChainForDir(dir: string): string[] {
  const clean = (dir || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean) return [];
  const parts = clean.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    out.push(parts.slice(0, i + 1).join("/"));
  }
  return out;
}

function mergeExpanded(prev: readonly string[], add: readonly string[]): string[] {
  if (add.length === 0) return [...prev];
  const set = new Set(prev);
  let changed = false;
  for (const p of add) {
    if (p && !set.has(p)) {
      set.add(p);
      changed = true;
    }
  }
  return changed ? Array.from(set) : [...prev];
}

export function useKnowledgeVault(options: KnowledgeVaultOptions): KnowledgeVault {
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [selectedDocId, setSelectedDocId] = useState<string>("");
  const [mode, setMode] = useState<"read" | "edit">("read");
  const [draftTitle, setDraftTitleState] = useState<string>("");
  const [draftBody, setDraftBodyState] = useState<string>("");
  const [baseline, setBaselineState] = useState<DraftBaseline>({ docId: "", title: "", body: "" });
  const [justSaved, setJustSaved] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<readonly string[]>([]);
  const [pendingAction, setPendingAction] = useState<PendingKnowledgeAction | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [docLoading, setDocLoading] = useState<boolean>(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveErrorCode, setSaveErrorCode] = useState<string | null>(null);
  const [externalUpdate, setExternalUpdate] = useState<ExternalUpdateNotice | null>(null);
  const [versions, setVersions] = useState<readonly DocVersionEntry[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const [versionContents, setVersionContents] = useState<Readonly<Record<number, VersionContentView>>>({});
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);
  const [knowledgeQuery, setKnowledgeQuery] = useState<string>("");
  const [revealSignal, setRevealSignal] = useState<DocRevealSignal | null>(null);

  const docsRef = useRef(docs);
  docsRef.current = docs;
  const selectedDocIdRef = useRef(selectedDocId);
  selectedDocIdRef.current = selectedDocId;
  const draftsRef = useRef({ draftTitle, draftBody });
  draftsRef.current = { draftTitle, draftBody };
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const pendingRef = useRef(pendingAction);
  pendingRef.current = pendingAction;
  const draftSeqRef = useRef(0);
  const returnDocIdRef = useRef<string>("");
  const draftDirRef = useRef<string>("");
  const hydrationSeqRef = useRef(0);
  const savingRef = useRef(false);
  const versionsBaseRef = useRef<string>("");
  const notifyRef = useRef(options.onNotify);
  notifyRef.current = options.onNotify;
  const externalRef = useRef(options.onExecuteExternal);
  externalRef.current = options.onExecuteExternal;
  const notify = useCallback((msg: string) => notifyRef.current(msg), []);

  const currentDoc = useMemo(
    () => docs.find((d) => d.id === selectedDocId) ?? null,
    [docs, selectedDocId],
  );
  const currentDocRef = useRef(currentDoc);
  currentDocRef.current = currentDoc;
  const folderTree = useMemo(() => buildVaultTree(docs), [docs]);
  const folders = useMemo(() => flattenVaultFolders(folderTree), [folderTree]);

  const setDrafts = useCallback((title: string, body: string): void => {
    draftsRef.current = { draftTitle: title, draftBody: body };
    setDraftTitleState(title);
    setDraftBodyState(body);
  }, []);
  const setBaseline = useCallback((next: DraftBaseline): void => {
    baselineRef.current = next;
    setBaselineState(next);
  }, []);

  // Dirty is measured against the last synced baseline (lossless edit body), never against the
  // masked read copy. A freshly selected doc before hydration has no baseline and is not dirty.
  const isDirty = currentDoc
    ? currentDoc.unsavedNew === true ||
      (baseline.docId === currentDoc.id &&
        (draftTitle !== baseline.title || draftBody !== baseline.body))
    : false;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  const setDraftTitle = useCallback((v: string) => {
    draftsRef.current = { ...draftsRef.current, draftTitle: v };
    setDraftTitleState(v);
    setJustSaved(false);
  }, []);
  const setDraftBody = useCallback((v: string) => {
    draftsRef.current = { ...draftsRef.current, draftBody: v };
    setDraftBodyState(v);
    setJustSaved(false);
  }, []);
  const clearSaveError = useCallback(() => {
    setSaveError(null);
    setSaveErrorCode(null);
  }, []);
  const dismissExternalUpdate = useCallback(() => setExternalUpdate(null), []);

  const refreshDocs = useCallback(async (preferDocId?: string): Promise<KnowledgeDoc[]> => {
    setLoading(true);
    try {
      const list = mapVaultSummaryList(await listVaultDocs(1000));
      const prev = docsRef.current;
      const prevById = new Map(prev.map((d) => [d.id, d]));
      const currentId = selectedDocIdRef.current;
      const drafts = draftsRef.current;
      const base = baselineRef.current;
      const currentOld = currentId ? prevById.get(currentId) : undefined;
      const dirtyForCurrent = Boolean(
        currentOld &&
          (currentOld.unsavedNew === true ||
            (base.docId === currentId && (drafts.draftTitle !== base.title || drafts.draftBody !== base.body))),
      );
      let external: ExternalUpdateNotice | null = null;
      const merged: KnowledgeDoc[] = list.map((summary) => {
        const old = prevById.get(summary.id);
        if (!old || old.unsavedNew || !old.loaded) return summary;
        const changed =
          summary.version !== old.version ||
          summary.title !== old.title ||
          (summary.updatedAt ?? "") !== (old.updatedAt ?? "");
        if (!changed) return old; // keep hydrated content/editContent/sha untouched
        if (summary.id === currentId && dirtyForCurrent) {
          // Never pair an old draft with a new sha; keep the old baseline so the next save gets a
          // real optimistic-lock conflict, and surface a non-blocking notice for an explicit choice.
          external = { docId: summary.id, incomingVersion: summary.version };
          return old;
        }
        // Clean doc changed on the server: drop to an unloaded summary so hydration refetches the
        // fresh body + sha; the clean baseline lets hydration update the editor buffer safely.
        return summary;
      });
      if (external) {
        const notice: ExternalUpdateNotice = external;
        setExternalUpdate((prevNotice) => {
          if (prevNotice && prevNotice.docId === notice.docId) return prevNotice;
          return notice;
        });
      } else if (currentId) {
        // clear a stale notice when the doc is no longer stale (unless another one is set below)
        setExternalUpdate((prevNotice) => (prevNotice && prevNotice.docId === currentId ? null : prevNotice));
      }
      const draftsLocal = prev.filter(
        (d) => d.unsavedNew && !list.some((s) => s.id === d.id),
      );
      setDocs([...merged, ...draftsLocal]);
      setLoadError(null);
      setExpandedFolders((prevExpanded) => {
        if (prevExpanded.length > 0) return prevExpanded;
        const topDirs: string[] = [];
        for (const item of list) {
          const dir = dirnameOfRelPath(item.relPath ?? item.sourceLink ?? "");
          const top = dir.split("/")[0] ?? "";
          if (top && !topDirs.includes(top)) topDirs.push(top);
        }
        const firstChain = ancestorFolderPaths(list[0]?.relPath ?? "");
        return Array.from(new Set([...topDirs, ...firstChain]));
      });
      setSelectedDocId((current) => {
        if (preferDocId && !dirtyForCurrent && (list.some((d) => d.id === preferDocId) || draftsLocal.some((d) => d.id === preferDocId))) {
          return preferDocId;
        }
        if (
          current &&
          (list.some((d) => d.id === current) || draftsLocal.some((d) => d.id === current))
        ) {
          return current;
        }
        return list[0]?.id ?? draftsLocal[0]?.id ?? "";
      });
      return list;
    } catch (cause) {
      setLoadError(errorMessageOf(cause));
      return [];
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (options.isActive === false) return;
    void refreshDocs();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hydrate the selected document on demand (list only carries summaries).
  useEffect(() => {
    const doc = docs.find((d) => d.id === selectedDocId);
    if (!doc || doc.loaded || doc.unsavedNew) return;
    const seq = ++hydrationSeqRef.current;
    setDocLoading(true);
    setDocError(null);
    void getReaderItem(doc.id)
      .then((item) => {
        if (seq !== hydrationSeqRef.current) return;
        const hydrated = applyReaderItemToDoc(doc, item);
        const editText = editTextOf(hydrated);
        setDocs((prev) => prev.map((d) => (d.id === doc.id ? hydrated : d)));
        const drafts = draftsRef.current;
        const base = baselineRef.current;
        const clean =
          base.docId !== doc.id ||
          (drafts.draftTitle === base.title && drafts.draftBody === base.body);
        if (clean) {
          const title = hydrated.title || doc.title;
          setDrafts(title, editText);
          setBaseline({ docId: doc.id, title, body: editText });
        }
        setDocLoading(false);
      })
      .catch((cause) => {
        if (seq !== hydrationSeqRef.current) return;
        setDocError(errorMessageOf(cause));
        setDocLoading(false);
      });
  }, [docs, selectedDocId, setDrafts, setBaseline]);

  const openDocNow = useCallback(
    (docId: string, nextMode: "read" | "edit" = "read"): boolean => {
      const target = docsRef.current.find((d) => d.id === docId);
      if (!target) {
        notifyRef.current("未找到对应文档");
        setPendingAction(null);
        return false;
      }
      setSelectedDocId(docId);
      setMode(nextMode);
      setJustSaved(false);
      setSaveError(null);
      setSaveErrorCode(null);
      setPendingAction(null);
      setExpandedFolders((prev) => mergeExpanded(prev, folderChainForDir(target.folderId === "root" ? "" : target.folderId)));
      const body = target.loaded || target.unsavedNew ? editTextOf(target) : "";
      const title = target.title;
      setDrafts(title, body);
      setBaseline({ docId: target.id, title, body });
      isDirtyRef.current = target.unsavedNew === true;
      setExternalUpdate((prevNotice) => (prevNotice && prevNotice.docId === target.id ? prevNotice : null));
      setVersions([]);
      setVersionsError(null);
      setVersionContents({});
      versionsBaseRef.current = "";
      notifyRef.current(`当前查看：${target.title}`);
      return true;
    },
    [setDrafts, setBaseline],
  );

  const createNewDocNow = useCallback((): void => {
    draftSeqRef.current += 1;
    const seq = draftSeqRef.current;
    const id = `doc-draft-${seq}`;
    const base = currentDocRef.current;
    returnDocIdRef.current = base?.id ?? "";
    const dir = base ? dirnameOfRelPath(base.relPath ?? base.sourceLink ?? "") : "";
    draftDirRef.current = dir;
    const fresh: KnowledgeDoc = {
      id,
      folderId: folderIdFromDir(dir),
      title: "未命名文档",
      version: 0,
      content: "",
      editContent: "",
      updatedLabel: "尚未保存",
      sourceLink: "",
      relPath: "",
      versions: [],
      unsavedNew: true,
      loaded: true,
      canEdit: true,
    };
    setDocs((prev) => {
      const cleaned = prev.filter((d) => !(d.unsavedNew && d.id === base?.id));
      return [fresh, ...cleaned];
    });
    setExpandedFolders((prev) => mergeExpanded(prev, folderChainForDir(dir)));
    setSelectedDocId(id);
    setDrafts("未命名文档", "");
    setBaseline({ docId: id, title: "未命名文档", body: "" });
    isDirtyRef.current = true;
    setMode("edit");
    setJustSaved(false);
    setSaveError(null);
    setSaveErrorCode(null);
    setPendingAction(null);
    notify("已新建一篇临时草稿（尚未保存，取消修改会自动移除）");
  }, [notify, setDrafts, setBaseline]);

  const saveCurrentDoc = useCallback(async (): Promise<boolean> => {
    const doc = currentDocRef.current;
    if (!doc) return false;
    if (savingRef.current) return false;
    const title = draftsRef.current.draftTitle.trim() || "未命名文档";
    const body = draftsRef.current.draftBody;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveErrorCode(null);
    try {
      if (doc.unsavedNew) {
        const existing = docsRef.current.filter((d) => !d.unsavedNew).map((d) => d.relPath ?? d.sourceLink ?? "");
        const relPath = buildUniqueRelPath(draftDirRef.current, title, existing);
        const item = await createVaultDoc({ title, relPath, bodyMarkdown: body });
        const newId = stripDocPrefix(item.id || "");
        const savedTitle = item.title || title;
        // `bodyMarkdown` is the masked reader copy; `editBodyMarkdown` is the lossless draft.
        const displayText = item.bodyMarkdown ?? body;
        const editText = item.editBodyMarkdown ?? body;
        const saved: KnowledgeDoc = {
          ...doc,
          id: newId,
          folderId: folderIdFromDir(dirnameOfRelPath(relPath)),
          title: savedTitle,
          content: displayText,
          editContent: editText,
          version: item.version ?? 1,
          baseSha256: item.sha256,
          updatedLabel: "刚刚",
          sourceLink: relPath,
          relPath,
          unsavedNew: false,
          loaded: true,
          canEdit: item.canEdit !== false,
        };
        setDocs((prev) => prev.map((d) => (d.id === doc.id ? saved : d)));
        setSelectedDocId(newId);
        setDrafts(savedTitle, editText);
        setBaseline({ docId: newId, title: savedTitle, body: editText });
        isDirtyRef.current = false;
        setExpandedFolders((prev) => mergeExpanded(prev, folderChainForDir(dirnameOfRelPath(relPath))));
        setJustSaved(true);
        setExternalUpdate(null);
        notify("已保存到知识记忆");
        return true;
      }
      const item = await updateReaderItem(doc.id, {
        bodyMarkdown: body,
        expectedBase: {
          version: doc.version,
          ...(doc.baseSha256 ? { sha256: doc.baseSha256 } : {}),
        },
      });
      const updated = applyReaderItemToDoc(
        { ...doc, title: doc.title },
        {
          ...item,
          title: doc.title,
          bodyMarkdown: item.bodyMarkdown ?? doc.content,
          editBodyMarkdown: item.editBodyMarkdown ?? body,
          canEdit: true,
          updatedAt: item.updatedAt ?? new Date().toISOString(),
        },
      );
      const editText = updated.editContent ?? body;
      setDocs((prev) => prev.map((d) => (d.id === doc.id ? updated : d)));
      setDrafts(updated.title, editText);
      setBaseline({ docId: doc.id, title: updated.title, body: editText });
      isDirtyRef.current = false;
      setJustSaved(true);
      setExternalUpdate((prevNotice) => (prevNotice && prevNotice.docId === doc.id ? null : prevNotice));
      notify("已保存到知识记忆");
      return true;
    } catch (cause) {
      const message = errorMessageOf(cause);
      setSaveError(message);
      setSaveErrorCode(errorCodeOf(cause));
      notify(`保存失败：${message}`);
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [notify, setDrafts, setBaseline]);

  const reloadCurrentDocFromServer = useCallback(async (): Promise<boolean> => {
    const doc = currentDocRef.current;
    if (!doc || doc.unsavedNew) return false;
    if (savingRef.current) return false;
    savingRef.current = true;
    setSaving(true);
    setDocLoading(true);
    try {
      const item = await getReaderItem(doc.id);
      const updated = applyReaderItemToDoc({ ...doc, baseSha256: undefined }, item);
      const title = updated.title || doc.title;
      const editText = editTextOf(updated);
      setDocs((prev) => prev.map((d) => (d.id === doc.id ? updated : d)));
      setDrafts(title, editText);
      setBaseline({ docId: doc.id, title, body: editText });
      isDirtyRef.current = false;
      setSaveError(null);
      setSaveErrorCode(null);
      setExternalUpdate((prevNotice) => (prevNotice && prevNotice.docId === doc.id ? null : prevNotice));
      setMode("read");
      setJustSaved(true);
      notify("已加载最新内容");
      return true;
    } catch (cause) {
      setSaveError(errorMessageOf(cause));
      setSaveErrorCode(errorCodeOf(cause));
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
      setDocLoading(false);
    }
  }, [notify, setDrafts, setBaseline]);

  const executeActionNow = useCallback(
    (action: PendingKnowledgeAction): void => {
      if (action.kind === "select-doc") {
        openDocNow(action.docId, "read");
        return;
      }
      if (action.kind === "mode") {
        const doc = currentDocRef.current;
        if (!doc) return;
        if (action.mode === "edit" && doc.canEdit === false) {
          notify("这篇文档当前无法编辑正文（磁盘文件缺失或正在变化）");
          return;
        }
        const title = doc.title;
        const body = editTextOf(doc);
        setDrafts(title, body);
        setBaseline({ docId: doc.id, title, body });
        isDirtyRef.current = false;
        setMode(action.mode);
        setPendingAction(null);
        setSaveError(null);
        setSaveErrorCode(null);
        setExternalUpdate(null);
        notify(action.mode === "edit" ? "已进入正文编辑" : "已切换为阅读视图");
        return;
      }
      if (action.kind === "new-doc") {
        createNewDocNow();
        return;
      }
      setPendingAction(null);
      externalRef.current(action);
    },
    [createNewDocNow, notify, openDocNow, setDrafts, setBaseline],
  );

  const requestKnowledgeAction = useCallback(
    (action: PendingKnowledgeAction): void => {
      if (action.kind === "select-doc" && action.docId === selectedDocIdRef.current) return;
      if (action.kind === "mode" && action.mode === modeRef.current) return;
      if (isDirtyRef.current) {
        setPendingAction(action);
        notify("这篇文档还有没保存的修改，请先选择怎么处理");
        return;
      }
      executeActionNow(action);
    },
    [executeActionNow, notify],
  );

  const resolveGuard = useCallback(
    async (choice: GuardChoice): Promise<void> => {
      const action = pendingRef.current;
      if (!action) return;
      if (choice === "continue") {
        setPendingAction(null);
        notify("已继续编辑，未保存的修改已保留");
        return;
      }
      if (choice === "save") {
        const ok = await saveCurrentDoc();
        if (!ok) return; // stay in guard; save error is shown
        // The guard is authoritative: clear the synchronous dirty ref before proceeding so the
        // follow-up openDocById() (deep link target) is never rejected by the old true value.
        isDirtyRef.current = false;
        setPendingAction(null);
        if (action.kind === "select-doc") {
          const doc = currentDocRef.current;
          openDocNow(action.docId, "read");
          if (doc) notify("已保存当前修改并切换文档");
          return;
        }
        if (action.kind === "mode") {
          setMode(action.mode);
          notify(action.mode === "edit" ? "已保存当前修改并继续编辑" : "已保存当前修改并切换视图");
          return;
        }
        if (action.kind === "new-doc") {
          createNewDocNow();
          return;
        }
        setMode("read");
        if (action.kind === "external-leave") {
          action.proceed();
          return;
        }
        externalRef.current(action);
        return;
      }
      // discard: restore last saved snapshot (removing an unsaved-new draft) then continue.
      const doc = currentDocRef.current;
      isDirtyRef.current = false;
      if (doc?.unsavedNew) {
        const remaining = docsRef.current.filter((d) => d.id !== doc.id);
        const fallback =
          remaining.find((d) => d.id === returnDocIdRef.current) ?? remaining[0] ?? null;
        setDocs(remaining);
        if (fallback) {
          setSelectedDocId(fallback.id);
          const body = fallback.loaded ? editTextOf(fallback) : "";
          setDrafts(fallback.title, body);
          setBaseline({ docId: fallback.id, title: fallback.title, body });
          isDirtyRef.current = fallback.unsavedNew === true;
        } else {
          setSelectedDocId("");
          setDrafts("", "");
          setBaseline({ docId: "", title: "", body: "" });
        }
        setVersions([]);
      } else if (doc) {
        const body = editTextOf(doc);
        setDrafts(doc.title, body);
        setBaseline({ docId: doc.id, title: doc.title, body });
      }
      setSaveError(null);
      setSaveErrorCode(null);
      setPendingAction(null);
      if (action.kind === "select-doc") {
        openDocNow(action.docId, "read");
        notify("已放弃未保存修改，已切换文档");
        return;
      }
      if (action.kind === "mode") {
        setMode(action.mode);
        notify("已放弃未保存修改，已恢复上次保存内容");
        return;
      }
      if (action.kind === "new-doc") {
        createNewDocNow();
        return;
      }
      setMode("read");
      setJustSaved(false);
      notify("已放弃未保存修改并离开");
      if (action.kind === "external-leave") {
        action.proceed();
        return;
      }
      externalRef.current(action);
    },
    [createNewDocNow, notify, openDocNow, saveCurrentDoc, setDrafts, setBaseline],
  );

  const cancelEdit = useCallback((): void => {
    const doc = currentDocRef.current;
    setSaveError(null);
    setSaveErrorCode(null);
    setPendingAction(null);
    if (!doc) return;
    if (doc.unsavedNew) {
      const remaining = docsRef.current.filter((d) => d.id !== doc.id);
      const fallback = remaining.find((d) => d.id === returnDocIdRef.current) ?? remaining[0] ?? null;
      setDocs(remaining);
      if (fallback) {
        setSelectedDocId(fallback.id);
        const body = fallback.loaded ? editTextOf(fallback) : "";
        setDrafts(fallback.title, body);
        setBaseline({ docId: fallback.id, title: fallback.title, body });
      } else {
        setSelectedDocId("");
        setDrafts("", "");
        setBaseline({ docId: "", title: "", body: "" });
      }
      isDirtyRef.current = false;
      setMode("read");
      setJustSaved(false);
      notify("已取消新建，未保存的临时草稿已从目录移除");
      return;
    }
    const body = editTextOf(doc);
    setDrafts(doc.title, body);
    setBaseline({ docId: doc.id, title: doc.title, body });
    isDirtyRef.current = false;
    setMode("read");
    setJustSaved(false);
    notify("已恢复上次保存的内容并退出编辑");
  }, [notify, setDrafts, setBaseline]);

  const toggleFolder = useCallback((folderId: string) => {
    setExpandedFolders((prev) => (prev.includes(folderId) ? prev.filter((x) => x !== folderId) : [...prev, folderId]));
  }, []);

  const loadVersions = useCallback(async (): Promise<void> => {
    const doc = currentDocRef.current;
    if (!doc || doc.unsavedNew) {
      setVersions([]);
      return;
    }
    setVersionsLoading(true);
    setVersionsError(null);
    try {
      const res = await getVaultVersions(doc.id);
      const current = res.currentVersion ?? doc.version;
      versionsBaseRef.current = res.currentSha256 ?? "";
      setVersions((res.versions ?? []).map((v) => mapVersionItem(v, current)));
    } catch (cause) {
      setVersionsError(errorMessageOf(cause));
    } finally {
      setVersionsLoading(false);
    }
  }, []);

  const loadVersionContent = useCallback(async (version: number): Promise<void> => {
    const doc = currentDocRef.current;
    if (!doc || doc.unsavedNew) return;
    setVersionContents((prev) => ({ ...prev, [version]: { loading: true } }));
    try {
      const res = await getVaultVersionContent(doc.id, version);
      setVersionContents((prev) => ({ ...prev, [version]: { loading: false, content: res.content ?? "" } }));
    } catch (cause) {
      setVersionContents((prev) => ({ ...prev, [version]: { loading: false, error: errorMessageOf(cause) } }));
    }
  }, []);

  const restoreVersion = useCallback(
    async (version: number): Promise<boolean> => {
      const doc = currentDocRef.current;
      if (!doc || doc.unsavedNew) return false;
      const base = versionsBaseRef.current || doc.baseSha256 || "";
      if (!base) {
        setVersionsError("缺少当前版本指纹，请关闭后重新打开版本面板再试");
        return false;
      }
      if (restoringVersion !== null) return false;
      setRestoringVersion(version);
      setVersionsError(null);
      try {
        const res = await restoreVaultVersion({ docId: doc.id, targetVersion: version, baseSha256: base });
        const item = await getReaderItem(doc.id);
        const updated = applyReaderItemToDoc(doc, item);
        const title = updated.title || doc.title;
        const editText = editTextOf(updated);
        setDocs((prev) => prev.map((d) => (d.id === doc.id ? updated : d)));
        setDrafts(title, editText);
        setBaseline({ docId: doc.id, title, body: editText });
        isDirtyRef.current = false;
        setMode("read");
        setJustSaved(true);
        setSaveError(null);
        setSaveErrorCode(null);
        setExternalUpdate((prevNotice) => (prevNotice && prevNotice.docId === doc.id ? null : prevNotice));
        notify(`已从 v${version} 恢复为新版本 v${res.newVersion}`);
        await loadVersions();
        return true;
      } catch (cause) {
        const message = errorMessageOf(cause);
        setVersionsError(`恢复失败：${message}`);
        notify(`恢复失败：${message}`);
        return false;
      } finally {
        setRestoringVersion(null);
      }
    },
    [loadVersions, notify, restoringVersion, setDrafts, setBaseline],
  );

  const runReconcile = useCallback(async (): Promise<{ readonly ok: boolean; readonly message: string }> => {
    try {
      const [rec, missing] = await Promise.all([reconcileStorage(true), listMissingDocs()]);
      const report = rec.report;
      const issues = report?.issues ?? [];
      const missingCount = Math.max(missing.length, report?.vaultMissingDocsCount ?? 0);
      const when = report?.checkedAt ? ` · ${report.checkedAt}` : "";
      const message =
        missingCount === 0 && issues.length === 0
          ? `检查完成：本地文件与记录一致${when}`
          : `检查完成：缺失文档 ${missingCount} 篇，磁盘问题 ${issues.length} 项${when}`;
      notify(message);
      return { ok: true, message };
    } catch (cause) {
      const message = `检查失败：${errorMessageOf(cause)}`;
      notify(message);
      return { ok: false, message };
    }
  }, [notify]);

  const adoptDraftText = useCallback(
    (text: string, title?: string): void => {
      let doc = currentDocRef.current;
      if (!doc) {
        createNewDocNow();
        doc = currentDocRef.current;
      }
      const nextTitle = title && title.trim() ? title.trim() : draftsRef.current.draftTitle;
      setDraftTitleState(nextTitle);
      draftsRef.current = { draftTitle: nextTitle, draftBody: text };
      setDraftBodyState(text);
      setMode("edit");
      setJustSaved(false);
      notify("已填入编辑器草稿，点「保存」后才会写入知识记忆");
    },
    [createNewDocNow, notify],
  );

  const openDocById = useCallback(
    async (
      docId: string,
      reveal?: { readonly version?: number; readonly line?: number },
      openOptions?: { readonly authorized?: boolean },
    ): Promise<boolean> => {
      if (
        !openOptions?.authorized &&
        isDirtyRef.current &&
        selectedDocIdRef.current !== docId
      ) {
        notifyRef.current("当前文档还有未保存的修改，请先保存或放弃后再打开另一篇文档");
        return false;
      }
      let target = docsRef.current.find((d) => d.id === docId);
      if (!target) {
        const list = await refreshDocs(docId);
        const found = list.find((d) => d.id === docId);
        if (!found) {
          notifyRef.current("未找到对应内容");
          return false;
        }
        // refreshDocs updates state asynchronously; select the fresh summary and let hydration
        // fetch its body on the next render.
        setSelectedDocId(docId);
        setMode("read");
        setJustSaved(false);
        setSaveError(null);
        setSaveErrorCode(null);
        setPendingAction(null);
        setExpandedFolders((prev) => mergeExpanded(prev, folderChainForDir(found.folderId === "root" ? "" : found.folderId)));
        const title = found.title;
        const body = found.loaded ? editTextOf(found) : "";
        setDrafts(title, body);
        setBaseline({ docId, title, body });
        isDirtyRef.current = false;
        setVersions([]);
        setVersionsError(null);
        setVersionContents({});
        versionsBaseRef.current = "";
        if (reveal && (reveal.version !== undefined || reveal.line !== undefined)) {
          setRevealSignal((prev) => ({
            docId,
            version: reveal.version,
            line: reveal.line,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
        }
        notifyRef.current(`当前查看：${found.title}`);
        return true;
      }
      openDocNow(docId, "read");
      if (reveal && (reveal.version !== undefined || reveal.line !== undefined)) {
        setRevealSignal((prev) => ({
          docId,
          version: reveal.version,
          line: reveal.line,
          nonce: (prev?.nonce ?? 0) + 1,
        }));
      }
      return true;
    },
    [openDocNow, refreshDocs, setDrafts, setBaseline],
  );

  const applyNavReveal = useCallback(
    async (
      target: MemoryNavTarget,
      revealOptions?: { readonly authorized?: boolean },
    ): Promise<boolean> => {
      if (target.lens !== "knowledge") return false;
      if (target.query !== undefined) setKnowledgeQuery(target.query);
      else if (target.docId) setKnowledgeQuery("");
      if (target.docId) {
        return await openDocById(
          target.docId,
          { version: target.version, line: target.line },
          revealOptions,
        );
      }
      return true;
    },
    [openDocById],
  );

  const saveStatusText = docLoading
    ? "正在读取…"
    : currentDoc?.unsavedNew
      ? "未保存草稿"
      : isDirty
        ? "有未保存修改"
        : saving
          ? "保存中…"
          : justSaved
            ? "已保存"
            : "已保存";
  const versionChipText = currentDoc?.unsavedNew ? "未保存草稿" : currentDoc ? `v${currentDoc.version}` : "";
  const guardPresentation = pendingAction
    ? pendingAction.kind === "select-doc" || pendingAction.kind === "mode"
      ? "inline"
      : "dialog"
    : null;

  return {
    docs,
    folders,
    folderTree,
    currentDoc,
    selectedDocId,
    mode,
    draftTitle,
    draftBody,
    isDirty,
    justSaved,
    saveStatusText,
    versionChipText,
    expandedFolders,
    pendingAction,
    guardPresentation,
    loading,
    loadError,
    docLoading,
    docError,
    saving,
    saveError,
    saveErrorCode,
    externalUpdate,
    versions,
    versionsLoading,
    versionsError,
    versionContents,
    restoringVersion,
    knowledgeQuery,
    revealSignal,
    setDraftTitle,
    setDraftBody,
    setKnowledgeQuery,
    clearSaveError,
    dismissExternalUpdate,
    toggleFolder,
    requestKnowledgeAction,
    resolveGuard,
    saveCurrentDoc,
    cancelEdit,
    refreshDocs,
    reloadCurrentDocFromServer,
    loadVersions,
    loadVersionContent,
    restoreVersion,
    runReconcile,
    adoptDraftText,
    openDocById,
    applyNavReveal,
  };
}
