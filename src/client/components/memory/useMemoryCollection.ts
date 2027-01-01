/**
 * 「记忆」lens live state: real `/memories` + `/evolution/inbox`, admission proposals,
 * visibility PATCH with rollback, edit via POST /memories + supersedesEntryId, and
 * evidence loading on demand. Zero sandbox seed fallback.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  adoptProposal,
  createMemory,
  errorMessageOf,
  getAdmissionProvenance,
  getEvolutionInbox,
  listMemories,
  preflightProposal,
  setMemoryVisibility,
  snoozeProposal,
} from "./liveMemoryApi.ts";
import { extractAdmissionEvidence, mapInbox, mapMemoryList } from "./memoryLiveMappers.ts";
import type { MemoryCategoryFilter, MemoryItem, MemoryProposal } from "./types.ts";

export type { MemoryCategoryFilter };

interface AcceptedRecord {
  readonly memoryId: string;
  readonly edited: boolean;
  readonly snapshot: MemoryProposal;
}

interface EvidenceState {
  readonly loading: boolean;
  readonly error?: string;
  readonly quotes?: readonly string[];
  readonly count?: number;
}

export interface ProposalEdit {
  readonly title?: string;
  readonly body?: string;
}

export interface ProposalDraft {
  readonly title: string;
  readonly body: string;
}

/** Most recent successful adoption — powers the "view just accepted memory" entry in the footer. */
export interface LastAcceptedMemory {
  readonly proposalId: string;
  readonly memoryId: string;
  readonly edited: boolean;
  readonly title: string;
}

export interface MemoryCollection {
  readonly memories: readonly MemoryItem[];
  readonly proposals: readonly MemoryProposal[];
  readonly lastAccepted: LastAcceptedMemory | null;
  readonly selectedId: string;
  readonly selectedMemory: MemoryItem | null;
  readonly category: MemoryCategoryFilter;
  readonly query: string;
  readonly showArchived: boolean;
  readonly categories: readonly string[];
  readonly activeCount: number;
  readonly archivedCount: number;
  readonly aiVisibleCount: number;
  readonly pendingCount: number;
  readonly filteredMemories: readonly MemoryItem[];
  readonly cardScrollTarget: { readonly id: string; readonly nonce: number } | null;
  readonly memoriesLoading: boolean;
  readonly proposalsLoading: boolean;
  readonly memoriesTruncated: boolean;
  readonly memoriesError: string | null;
  readonly proposalsError: string | null;
  readonly actionError: string | null;
  readonly lastActionError: () => string | null;
  readonly memoryBusyId: string | null;
  readonly proposalBusyId: string | null;
  readonly memoryDrafts: Readonly<Record<string, string>>;
  readonly editingMemoryId: string | null;
  readonly proposalDrafts: Readonly<Record<string, ProposalDraft>>;
  readonly editingProposalId: string | null;
  readonly hasDirtyDrafts: boolean;
  readonly beginMemoryEdit: (id: string) => void;
  readonly setMemoryDraft: (id: string, text: string) => void;
  readonly cancelMemoryEdit: (id: string) => void;
  readonly beginProposalEdit: (id: string) => void;
  readonly setProposalDraft: (id: string, patch: Partial<ProposalDraft>) => void;
  readonly cancelProposalEdit: (id: string) => void;
  readonly discardAllDrafts: () => void;
  readonly saveMemoryDraft: (id: string) => Promise<boolean>;
  readonly saveProposalDraft: (id: string) => Promise<boolean>;
  readonly saveAllDrafts: () => Promise<boolean>;
  readonly selectMemory: (id: string) => void;
  readonly setCategory: (cat: MemoryCategoryFilter) => void;
  readonly setQuery: (q: string) => void;
  readonly toggleShowArchived: () => void;
  readonly clearActionError: () => void;
  readonly refresh: () => Promise<void>;
  readonly revealMemory: (id: string) => Promise<boolean>;
  readonly toggleAiVisible: (id: string) => Promise<void>;
  readonly saveMemoryBody: (id: string, body: string) => Promise<boolean>;
  readonly toggleArchive: (id: string) => Promise<boolean>;
  readonly acceptProposal: (proposalId: string, edit?: ProposalEdit) => Promise<string | null>;
  readonly deferProposal: (proposalId: string) => Promise<void>;
  readonly undoProposal: (proposalId: string) => Promise<void>;
  readonly loadProposalEvidence: (proposalId: string) => Promise<void>;
}

export function useMemoryCollection(
  notify: (message: string) => void,
  options?: { readonly isActive?: boolean },
): MemoryCollection {
  const isActive = options?.isActive !== false;
  const [memories, setMemories] = useState<readonly MemoryItem[]>([]);
  const [serverProposals, setServerProposals] = useState<readonly MemoryProposal[]>([]);
  const [accepted, setAccepted] = useState<Readonly<Record<string, AcceptedRecord>>>({});
  const [lastAccepted, setLastAccepted] = useState<LastAcceptedMemory | null>(null);
  const [localDeferred, setLocalDeferred] = useState<ReadonlySet<string>>(() => new Set());
  const [evidence, setEvidence] = useState<Readonly<Record<string, EvidenceState>>>({});
  const [selectedId, setSelectedId] = useState<string>("");
  const [category, setCategory] = useState<MemoryCategoryFilter>("全部");
  const [query, setQuery] = useState<string>("");
  const [cardScrollTarget, setCardScrollTarget] = useState<{ readonly id: string; readonly nonce: number } | null>(null);
  const scrollNonceRef = useRef(0);
  const [memoriesLoading, setMemoriesLoading] = useState<boolean>(true);
  const [proposalsLoading, setProposalsLoading] = useState<boolean>(true);
  const [memoriesTruncated, setMemoriesTruncated] = useState<boolean>(false);
  const [memoriesError, setMemoriesError] = useState<string | null>(null);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const actionErrorRef = useRef<string | null>(null);
  const reportActionError = useCallback((message: string | null) => {
    actionErrorRef.current = message;
    setActionError(message);
  }, []);
  const lastActionError = useCallback((): string | null => actionErrorRef.current, []);
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null);
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null);
  const [memoryDrafts, setMemoryDrafts] = useState<Record<string, string>>({});
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null);
  const [proposalDrafts, setProposalDrafts] = useState<Record<string, ProposalDraft>>({});
  const [editingProposalId, setEditingProposalId] = useState<string | null>(null);
  const memoryDraftsRef = useRef(memoryDrafts);
  memoryDraftsRef.current = memoryDrafts;
  const proposalDraftsRef = useRef(proposalDrafts);
  proposalDraftsRef.current = proposalDrafts;
  const proposalsRef = useRef<readonly MemoryProposal[]>([]);
  const mountedRef = useRef(true);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  const busyMemoryRef = useRef<string | null>(null);
  const busyProposalRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const reloadProposals = useCallback(async (): Promise<void> => {
    setProposalsLoading(true);
    try {
      const buckets = mapInbox(await getEvolutionInbox());
      if (!mountedRef.current) return;
      setServerProposals([...buckets.pending, ...buckets.deferred]);
      setProposalsError(null);
    } catch (cause) {
      if (mountedRef.current) setProposalsError(errorMessageOf(cause));
    } finally {
      if (mountedRef.current) setProposalsLoading(false);
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    await Promise.all([reloadMemories(), reloadProposals()]);
  }, [reloadMemories, reloadProposals]);

  useEffect(() => {
    if (!isActive) return;
    void refresh();
  }, [isActive, refresh]);

  const proposals = useMemo<readonly MemoryProposal[]>(() => {
    const merged: MemoryProposal[] = [];
    for (const p of serverProposals) {
      // A just-accepted proposal leaves the pending/deferred queue immediately; it is never
      // re-pinned to the top. Until the refreshed inbox arrives, `accepted` keeps it suppressed.
      if (accepted[p.id]) continue;
      const ev = evidence[p.id];
      const deferredByLocal = localDeferred.has(p.id);
      const base: MemoryProposal =
        deferredByLocal && p.status === "pending" ? { ...p, status: "deferred", snoozed: true } : p;
      merged.push({
        ...base,
        evidenceQuotes: ev?.quotes ?? base.evidenceQuotes,
        evidenceCount: ev?.count ?? base.evidenceCount,
        evidenceLoaded: ev?.quotes !== undefined,
        evidenceLoading: ev?.loading === true,
        evidenceError: ev?.error,
      });
    }
    return merged;
  }, [serverProposals, accepted, localDeferred, evidence]);

  const selectedMemory = useMemo<MemoryItem | null>(() => {
    if (memories.length === 0) return null;
    return memories.find((m) => m.id === selectedId) ?? memories[0] ?? null;
  }, [memories, selectedId]);

  const categories = useMemo<readonly string[]>(() => {
    const out: string[] = ["全部"];
    for (const m of memories) {
      if (!out.includes(m.category)) out.push(m.category);
    }
    return out;
  }, [memories]);

  const activeCount = memories.length;
  const aiVisibleCount = useMemo(() => memories.filter((m) => m.aiVisible).length, [memories]);
  const pendingCount = useMemo(() => proposals.filter((p) => p.status === "pending").length, [proposals]);
  proposalsRef.current = proposals;

  const hasDirtyMemoryDrafts = useMemo(
    () => memories.some((m) => memoryDrafts[m.id] !== undefined && memoryDrafts[m.id] !== m.body),
    [memories, memoryDrafts],
  );
  const hasDirtyProposalDrafts = useMemo(
    () =>
      proposals.some((p) => {
        if (p.status === "accepted") return false;
        const draft = proposalDrafts[p.id];
        return draft !== undefined && (draft.title !== p.title || draft.body !== p.summary);
      }),
    [proposals, proposalDrafts],
  );
  const hasDirtyDrafts = hasDirtyMemoryDrafts || hasDirtyProposalDrafts;

  const filteredMemories = useMemo(() => {
    const q = query.trim().toLowerCase();
    return memories.filter((m) => {
      const catOk = category === "全部" || m.category === category;
      if (!catOk) return false;
      if (q === "") return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.body.toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [memories, category, query]);

  const clearActionError = useCallback(() => reportActionError(null), []);

  const revealMemory = useCallback(
    async (id: string): Promise<boolean> => {
      let list = memoriesRef.current as MemoryItem[];
      if (!list.some((m) => m.id === id)) {
        list = await reloadMemories(id);
      }
      if (!mountedRef.current) return list.some((m) => m.id === id);
      if (!list.some((m) => m.id === id)) {
        notifyRef.current(
          list.length >= 200 || memoriesTruncated
            ? "未找到这条记忆（不在当前加载的最新 200 条中）"
            : "未找到这条记忆",
        );
        return false;
      }
      setSelectedId(id);
      setCategory("全部");
      setQuery("");
      scrollNonceRef.current += 1;
      setCardScrollTarget({ id, nonce: scrollNonceRef.current });
      return true;
    },
    [memoriesTruncated, reloadMemories],
  );

  const selectMemory = useCallback((id: string) => {
    setSelectedId(id);
  }, []);

  const toggleShowArchived = useCallback(() => {
    // Backend has no archive/unarchive persistent state; the control is intentionally not rendered.
  }, []);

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
        notifyRef.current(actual ? "已设为 AI 可见" : "已设为对 AI 隐藏，不再注入上下文");
      } catch (cause) {
        if (!mountedRef.current) return;
        setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, aiVisible: target.aiVisible } : m)));
        reportActionError(`切换可见性失败：${errorMessageOf(cause)}`);
      } finally {
        busyMemoryRef.current = null;
        if (mountedRef.current) setMemoryBusyId(null);
      }
    },
    [],
  );

  const saveMemoryBody = useCallback(
    async (id: string, body: string): Promise<boolean> => {
      const clean = body.trim();
      if (!clean) return false;
      const target = memoriesRef.current.find((m) => m.id === id);
      if (!target) {
        reportActionError("这条记忆已不在当前列表中，请刷新后重试");
        return false;
      }
      if (clean === target.body.trim()) return true;
      if (busyMemoryRef.current) return false;
      busyMemoryRef.current = id;
      setMemoryBusyId(id);
      reportActionError(null);
      try {
        const res = await createMemory({
          scopeKind: target.scopeKind ?? "project",
          scopeId: target.scopeId ?? "default",
          kind: target.kind ?? "fact",
          title: target.title,
          body: clean,
          tags: [...target.tags],
          ...(target.aiVisible ? {} : { aiVisible: false }),
          supersedesEntryId: id,
          // The backend also inherits source_refs_json on supersede when omitted; sending the
          // predecessor's provenance explicitly keeps the edit contract obvious end to end.
          ...(target.sourceRefs && target.sourceRefs.length > 0 ? { sourceRefs: target.sourceRefs } : {}),
        });
        const newId = res.entry?.entryId;
        if (!newId) throw new Error("保存成功但没有返回新的记忆标识");
        if (!mountedRef.current) return true;
        const list = await reloadMemories(newId);
        if (!mountedRef.current) return true;
        const exists = list.some((m) => m.id === newId);
        setSelectedId(exists ? newId : list[0]?.id ?? "");
        setCategory("全部");
        setQuery("");
        scrollNonceRef.current += 1;
        setCardScrollTarget({ id: exists ? newId : list[0]?.id ?? newId, nonce: scrollNonceRef.current });
        // Saved as a new version: the old draft for the superseded entry is done.
        setMemoryDrafts((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          memoryDraftsRef.current = next;
          return next;
        });
        setEditingMemoryId((prev) => (prev === id ? null : prev));
        notifyRef.current("已保存为新版本（旧版本可追溯）");
        return true;
      } catch (cause) {
        if (mountedRef.current) reportActionError(`保存失败：${errorMessageOf(cause)}`);
        return false;
      } finally {
        busyMemoryRef.current = null;
        if (mountedRef.current) setMemoryBusyId(null);
      }
    },
    [reloadMemories],
  );

  const toggleArchive = useCallback(async (_id: string): Promise<boolean> => {
    // Honest degradation: backend has no archive write route; visibility switch carries the real reversible state.
    return false;
  }, []);

  const beginMemoryEdit = useCallback((id: string) => {
    const target = memoriesRef.current.find((m) => m.id === id);
    if (!target) return;
    setMemoryDrafts((prev) => {
      if (prev[id] !== undefined) return prev;
      const next = { ...prev, [id]: target.body };
      memoryDraftsRef.current = next;
      return next;
    });
    setEditingMemoryId(id);
    reportActionError(null);
  }, []);

  const setMemoryDraft = useCallback((id: string, text: string) => {
    setMemoryDrafts((prev) => {
      if (prev[id] === text) return prev;
      const next = { ...prev, [id]: text };
      memoryDraftsRef.current = next;
      return next;
    });
  }, []);

  const cancelMemoryEdit = useCallback((id: string) => {
    setMemoryDrafts((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      memoryDraftsRef.current = next;
      return next;
    });
    setEditingMemoryId((prev) => (prev === id ? null : prev));
    reportActionError(null);
  }, []);

  const beginProposalEdit = useCallback((id: string) => {
    const prop = proposalsRef.current.find((p) => p.id === id);
    if (!prop) return;
    setProposalDrafts((prev) => {
      if (prev[id] !== undefined) return prev;
      const next = { ...prev, [id]: { title: prop.title, body: prop.summary } };
      proposalDraftsRef.current = next;
      return next;
    });
    setEditingProposalId(id);
    reportActionError(null);
  }, []);

  const setProposalDraft = useCallback((id: string, patch: Partial<ProposalDraft>) => {
    setProposalDrafts((prev) => {
      const prop = proposalsRef.current.find((p) => p.id === id);
      const cur = prev[id] ?? { title: prop?.title ?? "", body: prop?.summary ?? "" };
      const nextDraft = { ...cur, ...patch };
      if (nextDraft.title === cur.title && nextDraft.body === cur.body) return prev;
      const next = { ...prev, [id]: nextDraft };
      proposalDraftsRef.current = next;
      return next;
    });
  }, []);

  const cancelProposalEdit = useCallback((id: string) => {
    setProposalDrafts((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      proposalDraftsRef.current = next;
      return next;
    });
    setEditingProposalId((prev) => (prev === id ? null : prev));
    reportActionError(null);
  }, []);

  const discardAllDrafts = useCallback(() => {
    memoryDraftsRef.current = {};
    proposalDraftsRef.current = {};
    setMemoryDrafts({});
    setProposalDrafts({});
    setEditingMemoryId(null);
    setEditingProposalId(null);
    reportActionError(null);
  }, []);

  const acceptProposal = useCallback(
    async (proposalId: string, edit?: ProposalEdit): Promise<string | null> => {
      if (busyProposalRef.current) return null;
      const prop = proposals.find((p) => p.id === proposalId);
      if (!prop) return null;
      if (prop.status === "accepted") return prop.acceptedMemoryId ?? null;
      const title = edit ? (edit.title ?? prop.title).trim() : prop.title;
      const body = edit ? (edit.body ?? prop.summary).trim() : prop.summary;
      if (edit) {
        if (!title || !body) {
          reportActionError("标题和正文都不能为空，写完整后再收下");
          return null;
        }
      }
      busyProposalRef.current = proposalId;
      setProposalBusyId(proposalId);
      reportActionError(null);
      try {
        const payload = edit
          ? { title, body, note: "inline_edit_adopt" }
          : { note: "direct_adopt" };
        const res = await adoptProposal(proposalId, payload);
        const newId = res.publishedEntryId ?? res.proposal?.publishedEntryId ?? "";
        if (!newId) throw new Error("采纳请求成功但没有返回新记忆标识");
        if (!mountedRef.current) return newId;
        setLastAccepted({
          proposalId,
          memoryId: newId,
          edited: res.wasEdited ?? Boolean(edit),
          title,
        });
        setProposalDrafts((prev) => {
          if (!(proposalId in prev)) return prev;
          const next = { ...prev };
          delete next[proposalId];
          proposalDraftsRef.current = next;
          return next;
        });
        setEditingProposalId((prev) => (prev === proposalId ? null : prev));
        setLocalDeferred((prev) => {
          if (!prev.has(proposalId)) return prev;
          const next = new Set(prev);
          next.delete(proposalId);
          return next;
        });
        const [list] = await Promise.all([reloadMemories(newId), reloadProposals()]);
        if (!mountedRef.current) return newId;
        // Commit the suppression only after both refreshes landed: MemoryLens mounts the UI-only
        // leaving snapshot in this same commit window, so the card never blanks out first and a
        // stale inbox response can never resurrect it before the snapshot exists.
        setAccepted((prev) => ({
          ...prev,
          [proposalId]: {
            memoryId: newId,
            edited: res.wasEdited ?? Boolean(edit),
            snapshot: { ...prop, title, summary: body, status: "pending" },
          },
        }));
        const exists = list.some((m) => m.id === newId);
        const targetId = exists ? newId : list[0]?.id ?? "";
        setSelectedId(targetId);
        setCategory("全部");
        setQuery("");
        // Deliberately no setCardScrollTarget on accept: the review queue keeps its scroll
        // position so the next pending card takes over in place for continuous keyboard review.
        // revealMemory() still scrolls on demand for deep links / "view just accepted" entries.
        notifyRef.current(edit ? "已按你改过的文字收进记忆" : "已收进记忆");
        return newId;
      } catch (cause) {
        if (mountedRef.current) reportActionError(`收进记忆失败：${errorMessageOf(cause)}`);
        return null;
      } finally {
        busyProposalRef.current = null;
        if (mountedRef.current) setProposalBusyId(null);
      }
    },
    [proposals, reloadMemories, reloadProposals],
  );

  const saveMemoryDraft = useCallback(
    async (id: string): Promise<boolean> => {
      const draft = memoryDraftsRef.current[id];
      if (draft === undefined) return true;
      const target = memoriesRef.current.find((m) => m.id === id);
      if (!target) {
        cancelMemoryEdit(id);
        return true;
      }
      if (!draft.trim()) {
        reportActionError("正文不能为空，写点内容再保存（或点取消放弃修改）");
        return false;
      }
      if (draft.trim() === target.body.trim()) {
        cancelMemoryEdit(id);
        return true;
      }
      return await saveMemoryBody(id, draft);
    },
    [cancelMemoryEdit, saveMemoryBody],
  );

  const saveProposalDraft = useCallback(
    async (id: string): Promise<boolean> => {
      const draft = proposalDraftsRef.current[id];
      if (draft === undefined) return true;
      const prop = proposalsRef.current.find((p) => p.id === id);
      if (!prop || prop.status === "accepted") {
        cancelProposalEdit(id);
        return true;
      }
      const title = draft.title.trim();
      const body = draft.body.trim();
      if (!title || !body) {
        reportActionError("标题和正文都不能为空，写完整后再收下");
        return false;
      }
      if (title === prop.title && body === prop.summary) {
        cancelProposalEdit(id);
        return true;
      }
      const newId = await acceptProposal(id, { title, body });
      return newId !== null;
    },
    [acceptProposal, cancelProposalEdit],
  );

  const saveAllDrafts = useCallback(async (): Promise<boolean> => {
    for (const id of Object.keys(memoryDraftsRef.current)) {
      const target = memoriesRef.current.find((m) => m.id === id);
      const draft = memoryDraftsRef.current[id];
      if (target && draft !== undefined && draft !== target.body) {
        const ok = await saveMemoryDraft(id);
        if (!ok) return false;
      }
    }
    for (const id of Object.keys(proposalDraftsRef.current)) {
      const prop = proposalsRef.current.find((p) => p.id === id);
      const draft = proposalDraftsRef.current[id];
      if (prop && prop.status !== "accepted" && draft && (draft.title !== prop.title || draft.body !== prop.summary)) {
        const ok = await saveProposalDraft(id);
        if (!ok) return false;
      }
    }
    return true;
  }, [saveMemoryDraft, saveProposalDraft]);

  const deferProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      if (busyProposalRef.current) return;
      busyProposalRef.current = proposalId;
      setProposalBusyId(proposalId);
      reportActionError(null);
      try {
        await snoozeProposal(proposalId, "先放一放，稍后处理");
        if (!mountedRef.current) return;
        setLocalDeferred((prev) => new Set(prev).add(proposalId));
        await reloadProposals();
        if (!mountedRef.current) return;
        notifyRef.current("已搁置，稍后可在「恢复待确认」重新运行预检");
      } catch (cause) {
        if (mountedRef.current) reportActionError(`搁置失败：${errorMessageOf(cause)}`);
      } finally {
        busyProposalRef.current = null;
        if (mountedRef.current) setProposalBusyId(null);
      }
    },
    [reloadProposals],
  );

  const undoProposal = useCallback(
    async (proposalId: string): Promise<void> => {
      if (busyProposalRef.current) return;
      busyProposalRef.current = proposalId;
      setProposalBusyId(proposalId);
      reportActionError(null);
      try {
        const updated = await preflightProposal(proposalId);
        if (!mountedRef.current) return;
        setLocalDeferred((prev) => {
          if (!prev.has(proposalId)) return prev;
          const next = new Set(prev);
          next.delete(proposalId);
          return next;
        });
        await reloadProposals();
        if (!mountedRef.current) return;
        if (updated?.readyState === "brewing") {
          notifyRef.current("已重新运行预检，但目前仍未就绪，请稍后再试");
        } else {
          notifyRef.current("已恢复为待确认");
        }
      } catch (cause) {
        if (mountedRef.current) reportActionError(`恢复待确认失败：${errorMessageOf(cause)}`);
      } finally {
        busyProposalRef.current = null;
        if (mountedRef.current) setProposalBusyId(null);
      }
    },
    [reloadProposals],
  );

  const loadProposalEvidence = useCallback(async (proposalId: string): Promise<void> => {
    const current = evidence[proposalId];
    if (current?.loading || current?.quotes !== undefined) return;
    setEvidence((prev) => ({ ...prev, [proposalId]: { ...(prev[proposalId] ?? {}), loading: true, error: undefined } }));
    try {
      const graph = await getAdmissionProvenance(proposalId);
      const { quotes, count } = extractAdmissionEvidence(graph);
      if (!mountedRef.current) return;
      setEvidence((prev) => ({ ...prev, [proposalId]: { loading: false, quotes, count } }));
    } catch (cause) {
      if (!mountedRef.current) return;
      const message = `读取依据原话失败：${errorMessageOf(cause)}`;
      setEvidence((prev) => ({ ...prev, [proposalId]: { loading: false, error: message } }));
      reportActionError(message);
    }
  }, [evidence]);

  return {
    memories,
    proposals,
    lastAccepted,
    selectedId: selectedMemory?.id ?? "",
    selectedMemory,
    category,
    query,
    showArchived: false,
    categories,
    activeCount,
    archivedCount: 0,
    aiVisibleCount,
    pendingCount,
    filteredMemories,
    cardScrollTarget,
    memoriesLoading,
    proposalsLoading,
    memoriesTruncated,
    memoriesError,
    proposalsError,
    actionError,
    lastActionError,
    memoryBusyId,
    proposalBusyId,
    memoryDrafts,
    editingMemoryId,
    proposalDrafts,
    editingProposalId,
    hasDirtyDrafts,
    beginMemoryEdit,
    setMemoryDraft,
    cancelMemoryEdit,
    beginProposalEdit,
    setProposalDraft,
    cancelProposalEdit,
    discardAllDrafts,
    saveMemoryDraft,
    saveProposalDraft,
    saveAllDrafts,
    selectMemory,
    setCategory,
    setQuery,
    toggleShowArchived,
    clearActionError,
    refresh,
    revealMemory,
    toggleAiVisible,
    saveMemoryBody,
    toggleArchive,
    acceptProposal,
    deferProposal,
    undoProposal,
    loadProposalEvidence,
  };
}
