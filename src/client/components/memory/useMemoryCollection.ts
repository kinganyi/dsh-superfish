/**
 * AI 记忆文档库 live state (entries only — admission proposals live exclusively in 系统进化):
 * - list via `GET /memories`, reader body via `GET /n1/knowledge/items/mem:<id>` (`bodyMarkdown`)
 * - visibility via `PATCH /memories/:id/visibility` with optimistic update + rollback
 * - create / edit via `POST /memories` (`supersedesEntryId` on edit so old versions stay traceable)
 * - edit drafts use the full list `body`, never the masked reader copy. Zero sandbox seeds.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchSuperfish } from "../../api.ts";
import {
  MemoryApiError,
  createMemory,
  errorMessageOf,
  listMemories,
  setMemoryVisibility,
  type ReaderItemDto,
} from "./liveMemoryApi.ts";
import { mapMemoryList } from "./memoryLiveMappers.ts";
import type { MemoryCategoryFilter, MemoryItem } from "./types.ts";

export type { MemoryCategoryFilter };

export type MemoryDocMode = "read" | "edit" | "new";

const VALID_SCOPE_KINDS = new Set(["project", "role", "bot", "session"]);

function normalizeScopeKind(raw: string | undefined): string {
  return raw && VALID_SCOPE_KINDS.has(raw) ? raw : "project";
}

interface DraftSnapshot {
  readonly title: string;
  readonly body: string;
  readonly tags: string;
  readonly kind: string;
  readonly scopeKind: string;
}

async function fetchMemoryReaderItem(entryId: string): Promise<ReaderItemDto> {
  const res = await fetchSuperfish<ReaderItemDto>(
    `/n1/knowledge/items/${encodeURIComponent(`mem:${entryId}`)}`,
  );
  if (!res.ok) throw new MemoryApiError(res.message, res.code, res.detailData);
  return res.data;
}

export interface MemoryCollection {
  readonly memories: readonly MemoryItem[];
  readonly selectedId: string;
  readonly selectedMemory: MemoryItem | null;
  readonly readerBody: string;
  readonly readerLoading: boolean;
  readonly readerError: string | null;
  readonly category: MemoryCategoryFilter;
  readonly categories: readonly string[];
  readonly scopeKind: string;
  readonly query: string;
  readonly filteredMemories: readonly MemoryItem[];
  readonly memoriesLoading: boolean;
  readonly memoriesError: string | null;
  readonly memoriesTruncated: boolean;
  readonly mode: MemoryDocMode;
  readonly draftTitle: string;
  readonly draftBody: string;
  readonly draftTags: string;
  readonly draftKind: string;
  readonly draftScopeKind: string;
  readonly isDirty: boolean;
  readonly hasDirtyDrafts: boolean;
  readonly saving: boolean;
  readonly actionError: string | null;
  readonly memoryBusyId: string | null;
  readonly lastActionError: () => string | null;
  readonly setCategory: (cat: MemoryCategoryFilter) => void;
  readonly setScopeKind: (scope: string) => void;
  readonly setQuery: (q: string) => void;
  readonly setDraftTitle: (v: string) => void;
  readonly setDraftBody: (v: string) => void;
  readonly setDraftTags: (v: string) => void;
  readonly setDraftKind: (v: string) => void;
  readonly setDraftScopeKind: (v: string) => void;
  readonly selectMemory: (id: string) => void;
  readonly revealMemory: (id: string) => Promise<boolean>;
  readonly reloadReader: () => Promise<void>;
  readonly refresh: () => Promise<void>;
  readonly toggleAiVisible: (id: string) => Promise<void>;
  readonly beginCreate: () => void;
  readonly beginEdit: (id?: string) => void;
  readonly cancelEdit: () => void;
  readonly saveDraft: () => Promise<boolean>;
  readonly discardAllDrafts: () => void;
  readonly saveAllDrafts: () => Promise<boolean>;
  readonly clearActionError: () => void;
}

function snapshotOf(m: MemoryItem): DraftSnapshot {
  return {
    title: m.title,
    body: m.body,
    tags: m.tags.join(", "),
    kind: m.kind ?? "fact",
    scopeKind: normalizeScopeKind(m.scopeKind),
  };
}

export function useMemoryCollection(
  notify: (message: string) => void,
  options?: { readonly isActive?: boolean },
): MemoryCollection {
  const isActive = options?.isActive !== false;
  const [memories, setMemories] = useState<readonly MemoryItem[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [category, setCategory] = useState<MemoryCategoryFilter>("全部");
  const [scopeKind, setScopeKind] = useState<string>("all");
  const [query, setQuery] = useState<string>("");
  const [memoriesLoading, setMemoriesLoading] = useState<boolean>(true);
  const [memoriesError, setMemoriesError] = useState<string | null>(null);
  const [memoriesTruncated, setMemoriesTruncated] = useState<boolean>(false);

  const [mode, setMode] = useState<MemoryDocMode>("read");
  const [draftTitle, setDraftTitleState] = useState<string>("");
  const [draftBody, setDraftBodyState] = useState<string>("");
  const [draftTags, setDraftTagsState] = useState<string>("");
  const [draftKind, setDraftKindState] = useState<string>("fact");
  const [draftScopeKind, setDraftScopeKindState] = useState<string>("project");
  const [baseline, setBaseline] = useState<DraftSnapshot>({
    title: "",
    body: "",
    tags: "",
    kind: "fact",
    scopeKind: "project",
  });

  const [readerBody, setReaderBody] = useState<string>("");
  const [readerLoading, setReaderLoading] = useState<boolean>(false);
  const [readerError, setReaderError] = useState<string | null>(null);
  const [readerNonce, setReaderNonce] = useState<number>(0);

  const [saving, setSaving] = useState<boolean>(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const draftsRef = useRef({ draftTitle, draftBody, draftTags, draftKind, draftScopeKind });
  draftsRef.current = { draftTitle, draftBody, draftTags, draftKind, draftScopeKind };
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const busyMemoryRef = useRef<string | null>(null);
  const savingRef = useRef(false);
  const readerSeqRef = useRef(0);
  const actionErrorRef = useRef<string | null>(null);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reportActionError = useCallback((message: string | null): void => {
    actionErrorRef.current = message;
    setActionError(message);
  }, []);
  const lastActionError = useCallback((): string | null => actionErrorRef.current, []);
  const clearActionError = useCallback(() => reportActionError(null), [reportActionError]);

  const applySnapshot = useCallback((snap: DraftSnapshot): void => {
    draftsRef.current = {
      draftTitle: snap.title,
      draftBody: snap.body,
      draftTags: snap.tags,
      draftKind: snap.kind,
      draftScopeKind: snap.scopeKind,
    };
    setDraftTitleState(snap.title);
    setDraftBodyState(snap.body);
    setDraftTagsState(snap.tags);
    setDraftKindState(snap.kind);
    setDraftScopeKindState(snap.scopeKind);
    baselineRef.current = snap;
    setBaseline(snap);
  }, []);

  const applyMemoryDraft = useCallback(
    (m: MemoryItem | null): void => {
      applySnapshot(
        m
          ? snapshotOf(m)
          : { title: "", body: "", tags: "", kind: "fact", scopeKind: "project" },
      );
    },
    [applySnapshot],
  );

  const reloadMemories = useCallback(async (preferId?: string): Promise<MemoryItem[]> => {
    setMemoriesLoading(true);
    try {
      const list = mapMemoryList(await listMemories(200));
      if (!mountedRef.current) return list;
      setMemories(list);
      setMemoriesTruncated(list.length >= 200);
      setMemoriesError(null);
      setSelectedId((prev) => {
        if (preferId && list.some((m) => m.id === preferId)) return preferId;
        if (prev && list.some((m) => m.id === prev)) return prev;
        return list[0]?.id ?? "";
      });
      return list;
    } catch (cause) {
      if (mountedRef.current) setMemoriesError(errorMessageOf(cause));
      return memoriesRef.current as MemoryItem[];
    } finally {
      if (mountedRef.current) setMemoriesLoading(false);
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    await reloadMemories();
  }, [reloadMemories]);

  useEffect(() => {
    if (!isActive) return;
    void reloadMemories();
  }, [isActive, reloadMemories]);

  const selectedMemory = useMemo<MemoryItem | null>(() => {
    if (memories.length === 0) return null;
    return memories.find((m) => m.id === selectedId) ?? memories[0] ?? null;
  }, [memories, selectedId]);

  // Keep drafts synced to the selected entry while in read mode.
  useEffect(() => {
    if (mode === "read") applyMemoryDraft(selectedMemory);
  }, [mode, selectedMemory, applyMemoryDraft]);

  const readerTargetId = mode === "new" ? "" : selectedMemory?.id ?? "";

  useEffect(() => {
    const id = readerTargetId;
    const seq = ++readerSeqRef.current;
    if (!id) {
      setReaderBody("");
      setReaderError(null);
      setReaderLoading(false);
      return;
    }
    let cancelled = false;
    setReaderLoading(true);
    setReaderError(null);
    void fetchMemoryReaderItem(id)
      .then((item) => {
        if (cancelled || seq !== readerSeqRef.current || !mountedRef.current) return;
        setReaderBody(item.bodyMarkdown ?? "");
        setReaderLoading(false);
      })
      .catch((cause) => {
        if (cancelled || seq !== readerSeqRef.current || !mountedRef.current) return;
        setReaderError(errorMessageOf(cause));
        setReaderLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [readerTargetId, readerNonce]);

  const reloadReader = useCallback(async (): Promise<void> => {
    setReaderNonce((n) => n + 1);
  }, []);

  const categories = useMemo<readonly string[]>(() => {
    const out: string[] = ["全部"];
    for (const m of memories) {
      if (!out.includes(m.category)) out.push(m.category);
    }
    return out;
  }, [memories]);

  const filteredMemories = useMemo<readonly MemoryItem[]>(() => {
    const q = query.trim().toLowerCase();
    return memories.filter((m) => {
      if (category !== "全部" && m.category !== category) return false;
      if (scopeKind !== "all" && m.scopeKind !== scopeKind) return false;
      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [memories, category, scopeKind, query]);

  const isDirty = useMemo(() => {
    if (mode === "new") {
      return draftTitle.trim() !== "" || draftBody.trim() !== "" || draftTags.trim() !== "";
    }
    if (mode === "edit") {
      return (
        draftTitle !== baseline.title ||
        draftBody !== baseline.body ||
        draftTags !== baseline.tags ||
        draftKind !== baseline.kind ||
        draftScopeKind !== baseline.scopeKind
      );
    }
    return false;
  }, [mode, draftTitle, draftBody, draftTags, draftKind, draftScopeKind, baseline]);

  const selectMemory = useCallback(
    (id: string): void => {
      const target = memoriesRef.current.find((m) => m.id === id);
      setSelectedId(id);
      setMode("read");
      reportActionError(null);
      if (target) applyMemoryDraft(target);
    },
    [applyMemoryDraft, reportActionError],
  );

  const revealMemory = useCallback(
    async (id: string): Promise<boolean> => {
      let list = memoriesRef.current as MemoryItem[];
      if (!list.some((m) => m.id === id)) {
        list = await reloadMemories(id);
      }
      if (!mountedRef.current) return list.some((m) => m.id === id);
      const target = list.find((m) => m.id === id);
      if (!target) {
        notifyRef.current(
          list.length >= 200
            ? "未找到这条记忆，不在当前加载的最近 200 条中"
            : "未找到这条记忆",
        );
        return false;
      }
      setCategory("全部");
      setScopeKind("all");
      setQuery("");
      setSelectedId(id);
      setMode("read");
      applyMemoryDraft(target);
      reportActionError(null);
      setReaderNonce((n) => n + 1);
      return true;
    },
    [applyMemoryDraft, reloadMemories, reportActionError],
  );

  const toggleAiVisible = useCallback(
    async (id: string): Promise<void> => {
      if (busyMemoryRef.current === id) return;
      const target = memoriesRef.current.find((m) => m.id === id);
      if (!target) return;
      const next = !target.aiVisible;
      busyMemoryRef.current = id;
      setMemoryBusyId(id);
      reportActionError(null);
      setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, aiVisible: next } : m)));
      try {
        const updated = await setMemoryVisibility(id, next);
        if (!mountedRef.current) return;
        const actual = typeof updated?.aiVisible === "boolean" ? updated.aiVisible : next;
        setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, aiVisible: actual } : m)));
        notifyRef.current(actual ? "已设为对 AI 可见" : "已设为对 AI 隐藏");
      } catch (cause) {
        if (!mountedRef.current) return;
        setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, aiVisible: target.aiVisible } : m)));
        reportActionError(`切换可见性失败：${errorMessageOf(cause)}`);
      } finally {
        busyMemoryRef.current = null;
        if (mountedRef.current) setMemoryBusyId(null);
      }
    },
    [reportActionError],
  );

  const beginCreate = useCallback((): void => {
    const selected = memoriesRef.current.find((m) => m.id === selectedIdRef.current);
    const nextScope = normalizeScopeKind(selected?.scopeKind);
    applySnapshot({
      title: "",
      body: "",
      tags: "",
      kind: "fact",
      scopeKind: nextScope,
    });
    setMode("new");
    reportActionError(null);
    notifyRef.current("已新建一篇记忆草稿，保存后写入");
  }, [applySnapshot, reportActionError]);

  const beginEdit = useCallback(
    (id?: string): void => {
      const targetId = id ?? selectedIdRef.current;
      const target = memoriesRef.current.find((m) => m.id === targetId);
      if (!target) return;
      setSelectedId(target.id);
      applyMemoryDraft(target);
      setMode("edit");
      reportActionError(null);
    },
    [applyMemoryDraft, reportActionError],
  );

  const cancelEdit = useCallback((): void => {
    const target = memoriesRef.current.find((m) => m.id === selectedIdRef.current) ?? selectedMemory;
    setMode("read");
    reportActionError(null);
    if (target) applyMemoryDraft(target);
  }, [applyMemoryDraft, reportActionError, selectedMemory]);

  const saveDraft = useCallback(async (): Promise<boolean> => {
    if (savingRef.current) return false;
    const currentMode = modeRef.current;
    if (currentMode === "read") return true;
    const title = draftsRef.current.draftTitle.trim();
    const body = draftsRef.current.draftBody.trim();
    if (!title) {
      reportActionError("请填写标题后再保存");
      return false;
    }
    if (!body) {
      reportActionError("正文不能为空，请填写内容后再保存");
      return false;
    }
    const prev = memoriesRef.current.find((m) => m.id === selectedIdRef.current);
    const nextScopeKind = normalizeScopeKind(draftsRef.current.draftScopeKind);
    const nextScopeId =
      prev && normalizeScopeKind(prev.scopeKind) === nextScopeKind ? prev.scopeId ?? "default" : "default";
    const tags = draftsRef.current.draftTags
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 12);

    savingRef.current = true;
    setSaving(true);
    reportActionError(null);
    try {
      const res = await createMemory({
        scopeKind: nextScopeKind,
        scopeId: nextScopeId,
        kind: draftsRef.current.draftKind || "fact",
        title,
        body,
        tags,
        ...(currentMode === "edit" && prev
          ? {
              aiVisible: prev.aiVisible,
              supersedesEntryId: prev.id,
              ...(prev.sourceRefs && prev.sourceRefs.length > 0 ? { sourceRefs: prev.sourceRefs } : {}),
            }
          : {}),
      });
      const newId = res.entry?.entryId;
      if (!newId) throw new Error("保存未返回记忆标识");
      if (!mountedRef.current) return true;
      await reloadMemories(newId);
      if (!mountedRef.current) return true;
      setSelectedId(newId);
      setMode("read");
      setCategory("全部");
      setScopeKind("all");
      setQuery("");
      setReaderNonce((n) => n + 1);
      reportActionError(null);
      notifyRef.current(currentMode === "edit" ? "已保存为新版本" : "已新建记忆文档");
      return true;
    } catch (cause) {
      if (mountedRef.current) reportActionError(`保存失败：${errorMessageOf(cause)}`);
      return false;
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [reloadMemories, reportActionError]);

  const discardAllDrafts = useCallback((): void => {
    setMode("read");
    reportActionError(null);
    const target = memoriesRef.current.find((m) => m.id === selectedIdRef.current) ?? null;
    applyMemoryDraft(target);
  }, [applyMemoryDraft, reportActionError]);

  const saveAllDrafts = useCallback(async (): Promise<boolean> => {
    if (modeRef.current === "read" || !isDirty) return true;
    return await saveDraft();
  }, [isDirty, saveDraft]);

  const setDraftTitle = useCallback((v: string) => setDraftTitleState(v), []);
  const setDraftBody = useCallback((v: string) => setDraftBodyState(v), []);
  const setDraftTags = useCallback((v: string) => setDraftTagsState(v), []);
  const setDraftKind = useCallback((v: string) => setDraftKindState(v), []);
  const setDraftScopeKind = useCallback((v: string) => setDraftScopeKindState(v), []);

  return {
    memories,
    selectedId: selectedMemory?.id ?? selectedId,
    selectedMemory: mode === "new" ? null : selectedMemory,
    readerBody,
    readerLoading,
    readerError,
    category,
    categories,
    scopeKind,
    query,
    filteredMemories,
    memoriesLoading,
    memoriesError,
    memoriesTruncated,
    mode,
    draftTitle,
    draftBody,
    draftTags,
    draftKind,
    draftScopeKind,
    isDirty,
    hasDirtyDrafts: isDirty,
    saving,
    actionError,
    memoryBusyId,
    lastActionError,
    setCategory,
    setScopeKind,
    setQuery,
    setDraftTitle,
    setDraftBody,
    setDraftTags,
    setDraftKind,
    setDraftScopeKind,
    selectMemory,
    revealMemory,
    reloadReader,
    refresh,
    toggleAiVisible,
    beginCreate,
    beginEdit,
    cancelEdit,
    saveDraft,
    discardAllDrafts,
    saveAllDrafts,
    clearActionError,
  };
}
