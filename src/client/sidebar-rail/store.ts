/** Pure sidebar-rail state + command layer (no React DOM; driven by useSyncExternalStore). */
import type { RailNoteScope, RailOutcomeFilter, RailQuestionAnswer } from "../../shared/sidebar-rail-contract.ts";
import type { RailClient } from "./client.ts";
import { createInitialRailState, rememberedViewTab, rememberViewTab, type RailBasketItem, type RailSnapshotState, type SidebarRailState } from "./state.ts";
import type { SidebarRailStore, SidebarRailStoreOptions } from "./store-types.ts";
import { createNotesActions } from "./store-notes.ts";
import { codeOf, createEpochKeeper, EMPTY_SNAPSHOT, messageOf, statusOf } from "./store-utils.ts";
import { getLibraryStore } from "../library-core/store.ts";
import { patchRailUiSession, readRailUiLastView, readRailUiSession } from "./ui-memory.ts";

export function createSidebarRailStore(client: RailClient, options: SidebarRailStoreOptions = {}): SidebarRailStore {
  let state = createInitialRailState();
  const listeners = new Set<() => void>();
  const notify = (): void => { for (const listener of [...listeners]) { try { listener(); } catch { /* listener errors are isolated */ } } };
  const set = (partial: Partial<SidebarRailState>): void => { state = { ...state, ...partial }; notify(); };
  const uuid = (): string => (options.uuid ? options.uuid() : globalThis.crypto.randomUUID());
  const epochs = createEpochKeeper(() => state.sessionUid);
  const notesActions = createNotesActions({ client, getState: () => state, set, uuid, epochs });

  async function loadContext(autoCandidate = false): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("context");
    set({ contextLoading: true, contextError: null });
    try {
      const context = await client.getContext(uid);
      if (!epochs.alive("context", t)) return;
      set({ context, contextLoading: false, contextError: null, sessionUid: context.sessionUid });
    } catch (error) {
      if (!epochs.alive("context", t)) return;
      if (statusOf(error) === 404 && options.resolveSessionUid && !state.context) {
        let mapped: string | null = null;
        try { mapped = await options.resolveSessionUid(uid); } catch { mapped = null; }
        if (!epochs.alive("context", t)) return;
        if (mapped && mapped !== uid) { set({ sessionUid: mapped }); return loadContext(autoCandidate); }
      }
      if (!epochs.alive("context", t)) return;
      if (autoCandidate && statusOf(error) === 404) {
        // 首页自动探测拿到的宿主会话号不属于任何项目：回到未选会话的中性空态，不亮红错。
        set({ sessionUid: null, context: null, contextLoading: false, contextError: null });
        return;
      }
      set({ contextLoading: false, contextError: messageOf(error) });
    }
  }

  async function loadInbox(scope?: RailNoteScope): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const nextScope = scope ?? state.inboxScope;
    const t = epochs.begin("inbox");
    set({ inboxLoading: true, inboxError: null, inboxScope: nextScope });
    try {
      const inbox = await client.listInbox(uid, nextScope);
      if (!epochs.alive("inbox", t)) return;
      const context = state.context ? { ...state.context, pendingCount: inbox.pendingCount } : state.context;
      const previous = state.inbox?.pendingCount ?? 0;
      set({ inbox, inboxLoading: false, inboxError: null, context,
        ...(inbox.pendingCount > previous ? { inboxHint: inbox.pendingCount } : {}) });
    } catch (error) { if (epochs.alive("inbox", t)) set({ inboxLoading: false, inboxError: messageOf(error) }); }
    void loadInboxProject();
  }

  /** Project-wide inbox count for the 4th tab badge: independent of the scoped list filter. */
  async function loadInboxProject(): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("inboxProject");
    set({ inboxProjectLoading: true, inboxProjectError: null });
    try {
      const inboxProject = await client.listInbox(uid, "project");
      if (!epochs.alive("inboxProject", t)) return;
      set({ inboxProject, inboxProjectLoading: false, inboxProjectError: null });
    } catch (error) {
      if (epochs.alive("inboxProject", t)) set({ inboxProjectLoading: false, inboxProjectError: messageOf(error) });
    }
  }

  async function loadOutcomes(): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("outcomes");
    set({ outcomes: { ...state.outcomes, loading: true, error: null } });
    try {
      const result = await client.listOutcomes(uid, state.outcomes.filter);
      if (!epochs.alive("outcomes", t)) return;
      set({ outcomes: { ...state.outcomes, items: result.items, loading: false, error: null } });
    } catch (error) { if (epochs.alive("outcomes", t)) set({ outcomes: { ...state.outcomes, loading: false, error: messageOf(error) } }); }
  }

  async function loadFunctions(): Promise<void> {
    const t = epochs.begin("functions");
    set({ functionsLoading: true, functionsError: null });
    try {
      const result = await client.listFunctions();
      if (!epochs.alive("functions", t)) return;
      set({ functions: result.items, functionsLoading: false, functionsError: null });
    } catch (error) { if (epochs.alive("functions", t)) set({ functionsLoading: false, functionsError: messageOf(error) }); }
  }

  async function refreshAll(autoCandidate = false): Promise<void> {
    const t = epochs.begin("refresh");
    await loadContext(autoCandidate);
    if (!epochs.aliveSession(t) || !state.context) return;
    if (state.context.projectId) void getLibraryStore(state.context.projectId).refresh();
    await Promise.all([loadInbox(), loadInboxProject(), loadOutcomes(), notesActions.loadNotes(), loadFunctions()]);
  }

  async function setSessionUid(next: string | null, setOptions?: { autoCandidate?: boolean }): Promise<void> {
    const trimmed = typeof next === "string" ? next.trim() : "";
    epochs.bumpSession();
    if (!trimmed) { state = createInitialRailState(); notify(); return; }
    const sessionMem = readRailUiSession(trimmed);
    const last = readRailUiLastView();
    const base = createInitialRailState();
    state = {
      ...base,
      sessionUid: trimmed,
      viewTab: sessionMem?.tab ?? rememberedViewTab(trimmed),
      notes: {
        ...base.notes,
        scope: sessionMem?.notes?.scope ?? last.notesScope ?? base.notes.scope,
        showDeleted: sessionMem?.notes?.showDeleted ?? last.notesShowDeleted ?? base.notes.showDeleted,
      },
      outcomes: {
        ...base.outcomes,
        filter: sessionMem?.outcomes?.filter ?? last.outcomesFilter ?? base.outcomes.filter,
      },
    };
    notify();
    await refreshAll(setOptions?.autoCandidate === true);
  }

  function setViewTab(tab: SidebarRailState["viewTab"]): void {
    rememberViewTab(state.sessionUid, tab);
    set({ viewTab: tab });
    patchRailUiSession(state.sessionUid, { tab });
    if (tab === "materials" && state.context?.projectId) void getLibraryStore(state.context.projectId).ensureLoaded();
    if (tab === "outcomes" && state.outcomes.items.length === 0 && !state.outcomes.loading) void loadOutcomes();
    if (tab === "notes" && state.notes.items.length === 0 && !state.notes.loading) void notesActions.loadNotes();
  }

  async function loadContextReceipt(): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("receipt");
    set({ contextReceiptLoading: true, contextReceiptError: null });
    try {
      const receipt = await client.getContextReceipt(uid);
      if (!epochs.alive("receipt", t)) return;
      set({ contextReceipt: receipt, contextReceiptLoading: false });
    } catch (error) { if (epochs.alive("receipt", t)) set({ contextReceiptLoading: false, contextReceiptError: messageOf(error) }); }
  }

  async function mountFunction(functionId: string): Promise<void> {
    const uid = state.sessionUid;
    if (!uid || state.busyActionId !== null) return;
    const t = epochs.begin("functionAction");
    set({ busyActionId: `mount:${functionId}`, actionMessage: null, functionsError: null });
    try {
      const result = await client.mountFunction(functionId, { sessionUid: uid });
      if (!epochs.alive("functionAction", t)) return;
      epochs.begin("context"); // Invalidate any in-flight loadContext so a pre-mount snapshot cannot overwrite mountedFunctions.
      set({ busyActionId: null, actionMessage: "已挂载职能，将在下一轮对话生效",
        context: state.context ? { ...state.context, mountedFunctions: result.mountedFunctions } : state.context });
    } catch (error) { if (epochs.alive("functionAction", t)) set({ busyActionId: null, functionsError: messageOf(error) }); }
  }

  async function unmountFunction(functionId: string): Promise<void> {
    const uid = state.sessionUid;
    if (!uid || state.busyActionId !== null) return;
    const t = epochs.begin("functionAction");
    set({ busyActionId: `unmount:${functionId}`, actionMessage: null, functionsError: null });
    try {
      const result = await client.unmountFunction(functionId, { sessionUid: uid });
      if (!epochs.alive("functionAction", t)) return;
      epochs.begin("context"); // Invalidate any in-flight loadContext so a pre-unmount snapshot cannot restore stale mountedFunctions.
      set({ busyActionId: null, actionMessage: "已卸载职能，将在下一轮对话生效",
        context: state.context ? { ...state.context, mountedFunctions: result.mountedFunctions } : state.context });
    } catch (error) { if (epochs.alive("functionAction", t)) set({ busyActionId: null, functionsError: messageOf(error) }); }
  }

  async function answerQuestion(ticketId: string, answers: readonly RailQuestionAnswer[]): Promise<void> {
    if (state.busyActionId !== null) return;
    const t = epochs.begin("inboxAction");
    set({ busyActionId: `question:${ticketId}`, inboxError: null, actionMessage: null });
    try {
      const result = await client.answerQuestion(ticketId, { answers, requestId: uuid() });
      if (!epochs.alive("inboxAction", t)) return;
      await loadInbox();
      if (!epochs.alive("inboxAction", t)) return;
      set({ busyActionId: null, actionMessage: result.unblockedLive
        ? "答案已保存，对方会话已继续运行"
        : "答案已保存，待办已更新" });
    } catch (error) { if (epochs.alive("inboxAction", t)) set({ busyActionId: null, inboxError: messageOf(error) }); }
  }

  async function decideApproval(approvalId: string, decision: "approved" | "rejected", scope?: "once" | "session"): Promise<void> {
    if (state.busyActionId !== null) return;
    const t = epochs.begin("inboxAction");
    set({ busyActionId: `approval:${approvalId}`, inboxError: null, actionMessage: null });
    try {
      await client.decideApproval(approvalId, { decision, ...(scope ? { scope } : {}) });
      if (!epochs.alive("inboxAction", t)) return;
      await loadInbox();
      if (!epochs.alive("inboxAction", t)) return;
      set({ busyActionId: null, actionMessage: decision === "approved"
        ? "已批准，仅本次有效" : "已拒绝" });
    } catch (error) { if (epochs.alive("inboxAction", t)) set({ busyActionId: null, inboxError: messageOf(error) }); }
  }

  async function searchMaterials(query?: string, kind?: SidebarRailState["materials"]["kind"]): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const nextQuery = query ?? state.materials.query;
    const nextKind = kind ?? state.materials.kind;
    const t = epochs.begin("materials");
    set({ materials: { ...state.materials, loading: true, error: null, query: nextQuery, kind: nextKind } });
    try {
      const result = await client.searchMaterials(uid, { query: nextQuery, kind: nextKind });
      if (!epochs.alive("materials", t)) return;
      set({ materials: { ...state.materials, items: result.items, loading: false, error: null, query: nextQuery, kind: nextKind } });
    } catch (error) { if (epochs.alive("materials", t)) set({ materials: { ...state.materials, loading: false, error: messageOf(error) } }); }
  }

  async function loadMaterialDetail(materialId: string): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("detail");
    set({ materials: { ...state.materials, detailLoading: true, detailError: null } });
    try {
      const detail = await client.getMaterialDetail(materialId, uid);
      if (!epochs.alive("detail", t)) return;
      set({ materials: { ...state.materials, selectedDetail: detail, detailLoading: false, detailError: null } });
    } catch (error) { if (epochs.alive("detail", t)) set({ materials: { ...state.materials, detailLoading: false, detailError: messageOf(error) } }); }
  }

  async function authorizeMaterial(materialId: string): Promise<void> {
    const uid = state.sessionUid;
    if (!uid) return;
    const t = epochs.begin("authorize");
    set({ materials: { ...state.materials, authorizeMessage: null } });
    try {
      const result = await client.authorizeMaterial(materialId, { sessionUid: uid, scope: "session" });
      if (!epochs.alive("authorize", t)) return;
      set({ materials: { ...state.materials, authorizeMessage: result.message } });
    } catch (error) { if (epochs.alive("authorize", t)) set({ materials: { ...state.materials, authorizeMessage: `授权失败：${messageOf(error)}` } }); }
  }

  async function setOutcomeFilter(filter: RailOutcomeFilter): Promise<void> {
    set({ outcomes: { ...state.outcomes, filter } });
    patchRailUiSession(state.sessionUid, { outcomes: { filter } });
    await loadOutcomes();
  }

  function setSnapshot(deliveryId: string, next: RailSnapshotState): void {
    set({ outcomes: { ...state.outcomes, snapshots: { ...state.outcomes.snapshots, [deliveryId]: next } } });
  }

  async function loadSnapshot(deliveryId: string): Promise<void> {
    const key = `snap:${deliveryId}`;
    const t = epochs.begin(key);
    const prev = state.outcomes.snapshots[deliveryId] ?? EMPTY_SNAPSHOT;
    setSnapshot(deliveryId, { ...prev, loading: true, error: null, notReady: false });
    try {
      const data = await client.getArtifactSnapshot(deliveryId);
      if (!epochs.alive(key, t)) return;
      setSnapshot(deliveryId, { loading: false, error: null, notReady: false, data });
    } catch (error) {
      if (!epochs.alive(key, t)) return;
      const notReady = statusOf(error) === 404 || statusOf(error) === 503 || codeOf(error) === "ARTIFACT_LEDGER_NOT_READY";
      setSnapshot(deliveryId, { loading: false, error: notReady ? null : messageOf(error), notReady, data: null });
    }
  }

  async function captureSnapshot(deliveryId: string): Promise<void> {
    const key = `snap:${deliveryId}`;
    const t = epochs.begin(key);
    try { await client.captureArtifactSnapshot(deliveryId); if (!epochs.alive(key, t)) return; await loadSnapshot(deliveryId); }
    catch (error) { if (epochs.alive(key, t)) setSnapshot(deliveryId, { ...(state.outcomes.snapshots[deliveryId] ?? EMPTY_SNAPSHOT), loading: false, error: messageOf(error) }); }
  }

  async function reviewAnnotation(annotationId: string, verdict: "confirmed" | "rejected" | "iterate" | "adopted", deliveryId: string): Promise<void> {
    const key = `snap:${deliveryId}`;
    const t = epochs.begin(key);
    try { await client.reviewAnnotation(annotationId, { verdict }); if (!epochs.alive(key, t)) return; await loadSnapshot(deliveryId); }
    catch (error) { if (epochs.alive(key, t)) setSnapshot(deliveryId, { ...(state.outcomes.snapshots[deliveryId] ?? EMPTY_SNAPSHOT), error: messageOf(error) }); }
  }

  function addToBasket(item: Omit<RailBasketItem, "key"> & { key?: string }): void {
    const ref = item.kind === "outcome" && item.deliveryId ? `${item.refId ?? item.label}::${item.deliveryId}` : (item.refId ?? item.label);
    const key = item.key ?? `${item.kind}:${ref}`;
    const exists = state.basket.items.some(entry => entry.key === key
      || (entry.kind === item.kind && (entry.refId ?? entry.label) === (item.refId ?? item.label)
        && (entry.deliveryId ?? "") === (item.deliveryId ?? "")));
    if (exists) { set({ basket: { ...state.basket, open: true, notice: "已在引用篮中" } }); return; }
    set({ basket: { ...state.basket, items: [...state.basket.items, { ...item, key }], open: true, notice: "已加入引用篮" } });
  }
  function removeFromBasket(key: string): void {
    set({ basket: { ...state.basket, items: state.basket.items.filter(item => item.key !== key) } });
  }
  function updateBasketItemNote(key: string, note: string): void {
    set({ basket: { ...state.basket, items: state.basket.items.map(item => item.key === key ? { ...item, note } : item) } });
  }
  function clearBasket(): void {
    set({ basket: { ...state.basket, items: [], lastResult: null, error: null, notice: null } });
  }
  function setBasketOpen(open: boolean): void { set({ basket: { ...state.basket, open } }); }

  async function deliverBasket(input: { target: "current" | "seat"; targetSessionUid?: string; instruction?: string }): Promise<void> {
    if (state.basket.sending) return;
    if (state.basket.items.length === 0) { set({ basket: { ...state.basket, error: "引用篮是空的，请先添加要带的内容" } }); return; }
    if (input.target === "seat" && !(input.targetSessionUid ?? "").trim()) {
      set({ basket: { ...state.basket, error: "请填写目标席位的会话标识" } }); return;
    }
    const requestId = state.basket.pendingRequestId ?? uuid();
    const t = epochs.begin("basket");
    const fromUid = state.sessionUid ?? "";
    const submitted = state.basket.items;
    const sentKeys = new Set(submitted.map(item => item.key));
    set({ basket: { ...state.basket, sending: true, error: null, notice: null, pendingRequestId: requestId } });
    try {
      const result = await client.deliverBasket({
        fromSessionUid: fromUid,
        items: state.basket.items.map(item => ({
          kind: item.kind, ...(item.refId !== undefined ? { refId: item.refId } : {}), label: item.label,
          ...(item.text !== undefined ? { text: item.text } : {}), ...(item.note !== undefined ? { note: item.note } : {}),
          ...(item.deliveryId !== undefined ? { deliveryId: item.deliveryId } : {}),
        })),
        target: input.target,
        ...(input.target === "seat" && input.targetSessionUid ? { targetSessionUid: input.targetSessionUid } : {}),
        ...(input.instruction?.trim() ? { instruction: input.instruction.trim() } : {}),
        requestId,
      });
      if (!epochs.alive("basket", t)) return;
      if (result.state === "queued") {
        const skippedIndexes = new Set((result.skipped ?? []).map(skip => skip.index - 1));
        const skippedKeys = new Set(submitted.filter((_, index) => skippedIndexes.has(index)).map(item => item.key));
        set({ basket: { ...state.basket, items: state.basket.items.filter(item => !sentKeys.has(item.key) || skippedKeys.has(item.key)), sending: false, pendingRequestId: null, lastResult: result, error: null } });
      } else {
        set({ basket: { ...state.basket, sending: false, lastResult: result, error: result.message } });
      }
    } catch (error) { if (epochs.alive("basket", t)) set({ basket: { ...state.basket, sending: false, error: messageOf(error) } }); }
  }

  async function loadSeatOptions(): Promise<void> {
    const projectId = state.context?.projectId;
    if (!projectId) return;
    const t = epochs.begin("seat");
    try {
      const rows = await client.listProjectSessions(projectId);
      if (!epochs.alive("seat", t)) return;
      set({ basket: { ...state.basket, seatOptions: rows.filter(row => row.sessionUid !== state.sessionUid) } });
    } catch { /* the manual session id input remains available */ }
  }

  return {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setViewTab, setSessionUid, refreshAll, loadContext, loadContextReceipt, loadFunctions, mountFunction, unmountFunction,
    loadInbox, setInboxScope: async scope => { await loadInbox(scope); }, answerQuestion, decideApproval,
    searchMaterials, loadMaterialDetail, authorizeMaterial, loadOutcomes, setOutcomeFilter, loadSnapshot, captureSnapshot,
    reviewAnnotation, ...notesActions, reloadNotes: notesActions.reloadNotes, addToBasket, removeFromBasket, updateBasketItemNote, clearBasket,
    setBasketOpen, deliverBasket, loadSeatOptions,
  };
}
