/**
 * PartnersStudio — the two-section「伙伴」view with real backend-bound state.
 *
 * Visible information architecture (owner IN-2026-12-31-010 #6):
 *  - 「全部伙伴」: gallery cards; clicking a partner opens the partner detail in
 *    a real SfDialog which owns mounting / unmounting.
 *  - 「全部职能」: standalone catalogue from GET /functions (all six statuses,
 *    mounted and unmounted) keyed by functionId; selecting a function shows its
 *    real detail + revision workshop. Mounting never happens here.
 *
 * State held here so section / function switches never drop work:
 *  - local unsaved draft buffers keyed by functionId, synced to server baselines;
 *  - single-layer leave guard (cancelled or saved through the real API);
 *  - nav target handling (old deep links stay compatible) and external leave guard;
 *  - real mount ownership comes from GET /bots mountedFunctions (passed by
 *    LivePartnersPage) — never from a single partnerId bucket.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfAlertIcon, SfButton, SfDialog } from "../ui/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { LeaveGuardDialog } from "./LeaveGuardDialog.tsx";
import { FunctionWorkshop, type PublishApproval } from "./FunctionWorkshop.tsx";
import { FunctionsDirectory } from "./FunctionsDirectory.tsx";
import {
  LENS_ITEMS,
  cloneDraftState,
  countPublished,
  draftFromFunction,
  draftsEqual,
  reconcileDraftBaselineStore,
  type FunctionDef,
  type FunctionDraftState,
  type PartnerDef,
  type PartnerLens,
  type PartnerLensInput,
} from "./model.ts";
import { PartnerDetail } from "./PartnerDetail.tsx";
import { PartnerGallery } from "./PartnerGallery.tsx";
import { PartnerEditorDialog } from "./PartnerEditorDialog.tsx";
import { PartnerBackdropDialog } from "./PartnerBackdropDialog.tsx";
import { apiErrorMessage } from "./livePartnersApi.ts";
import type {
  AiRequestInput,
  AiTaskState,
  CaseInput,
  CreateFunctionInput,
  LongTermSaveInput,
  MemoryReadResult,
  PartnerCreateInput,
  PartnerPositionView,
  PartnerUpdateInput,
  PartnerMemoryView,
  PartnersNavTarget,
  PermissionRowWithMeta,
  ReceiptRow,
  DetailDraftGuard,
} from "./livePartnersTypes.ts";
import { usePartnersStyles } from "./partnersStyles.ts";

export interface LeaveGuardHandle {
  readonly isDirty: () => boolean;
  readonly requestLeave: (action: () => void, reason?: string) => void;
}

export interface PartnersStudioProps {
  // ---- live data (from LivePartnersPage) ----
  readonly partners?: readonly PartnerDef[];
  readonly flagshipPartner?: PartnerDef | null;
  readonly positions?: Readonly<Record<string, readonly PartnerPositionView[]>>;
  /** Function catalogue (details + briefs), independent of any partner filter. */
  readonly functions?: readonly FunctionDef[];
  /** Additional catalogue entries (back-compatible merge candidates / direct callers). */
  readonly allFunctions?: readonly FunctionDef[];
  /** Real active mount map: PartnerDef.id -> functionIds from GET /bots mountedFunctions. */
  readonly mountsByPartner?: Readonly<Record<string, readonly string[]>>;
  readonly loading?: boolean;
  readonly loadError?: string | null;
  readonly onRetry?: () => void;
  readonly isActive?: boolean;
  readonly navTarget?: PartnersNavTarget | null;
  readonly onNavTargetHandled?: (seq: number) => void;
  readonly onOpenSheHome: () => void;
  readonly onRequestSettings?: () => void;
  readonly onOpenSettings?: (section?: string, anchor?: string) => void;
  readonly onOpenProjectField?: (projectKey: string, view?: "settings" | "materials") => void;
  readonly registerLeaveGuard?: (guard: (proceed: () => void, reason?: string) => void) => () => void;
  /** Old lens names stay accepted for real deep-entry callers; "detail" opens the dialog. */
  readonly initialLens?: PartnerLensInput;
  readonly initialPartnerId?: string;
  readonly initialFunctionId?: string;
  readonly guardRegistry?: { current: LeaveGuardHandle | null };
  readonly onReceipt?: (message: string) => void;

  // ---- real async commands ----
  readonly saveDraftCommand?: (functionId: string, draft: FunctionDraftState) => Promise<FunctionDef>;
  readonly submitReviewCommand?: (functionId: string, draft: FunctionDraftState) => Promise<FunctionDef>;
  readonly publishCommand?: (functionId: string, draft: FunctionDraftState) => Promise<FunctionDef>;
  readonly newRevisionCommand?: (functionId: string, draft: FunctionDraftState) => Promise<FunctionDef>;
  readonly rollbackCommand?: (functionId: string, targetRevisionId: string, reason: string) => Promise<FunctionDef>;
  readonly recordOutcomeCommand?: (functionId: string, input: { success: boolean; revisionId: string | null; note: string }) => Promise<FunctionDef>;
  readonly addCaseCommand?: (functionId: string, input: CaseInput) => Promise<FunctionDef>;
  readonly draftAiCommand?: (functionId: string, input: AiRequestInput) => Promise<AiTaskState>;
  readonly pollAiTaskCommand?: (taskId: string) => Promise<AiTaskState>;
  readonly reloadFunctionCommand?: (functionId: string) => Promise<FunctionDef | null>;
  readonly mergeFunctionsCommand?: (
    targetFunctionId: string,
    sourceIds: string[],
    whyChange: string,
    draft: FunctionDraftState,
  ) => Promise<FunctionDef>;
  readonly createPartnerCommand?: (input: PartnerCreateInput) => Promise<PartnerDef | void>;
  readonly updatePartnerCommand?: (partner: PartnerDef, input: PartnerUpdateInput) => Promise<PartnerDef | void>;
  readonly createFunctionCommand?: (partner: PartnerDef, input: CreateFunctionInput) => Promise<FunctionDef | void>;
  readonly importFunctionCommand?: (partner: PartnerDef, raw: string) => Promise<FunctionDef | void>;
  readonly mountFunctionCommand?: (botId: string, functionId: string) => Promise<void>;
  readonly unmountFunctionCommand?: (botId: string, functionId: string) => Promise<void>;
  readonly loadMemoryCommand?: (botId: string) => Promise<PartnerMemoryView>;
  readonly readLongTermCommand?: (botId: string, memoryId: string) => Promise<MemoryReadResult>;
  readonly saveLongTermCommand?: (botId: string, input: LongTermSaveInput) => Promise<{ entryId?: string } | void>;
  readonly setMemoryVisibilityCommand?: (entryId: string, aiVisible: boolean) => Promise<void>;
  readonly loadPoliciesCommand?: (botId: string) => Promise<PermissionRowWithMeta[]>;
  readonly loadReceiptsCommand?: (botId: string) => Promise<ReceiptRow[]>;
}

interface LeaveGuardState {
  readonly action: (draftOverride?: FunctionDraftState) => void;
  readonly reason: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onCancel?: () => void;
  readonly source: "revision" | "detail";
  readonly saveLabel?: string;
  readonly hint?: string;
}

interface DraftStore {
  readonly drafts: Record<string, FunctionDraftState>;
  readonly saved: Record<string, FunctionDraftState>;
}

/** A function view model is editable only when it came from a full detail (or is a full legacy fixture). */
function isDetailReady(fn: FunctionDef): boolean {
  if (fn.detailLoaded === true) return true;
  if (fn.detailLoaded === false) return false;
  return fn.steps.length > 0 || (fn.revisions?.length ?? 0) > 0;
}

function initialSection(lens: PartnerLensInput | undefined): PartnerLens {
  return lens === "revision" || lens === "functions" ? "functions" : "all";
}

export function PartnersStudio(props: PartnersStudioProps): ReactElement {
  usePartnersStyles();
  const basePartners = props.partners ?? [];
  const baseFunctions = props.functions ?? [];
  const extraFunctions = props.allFunctions ?? [];
  const loading = props.loading === true && basePartners.length === 0;
  const disconnected = props.partners === undefined && props.functions === undefined && !props.loading && !props.loadError;

  const [partnerOverrides, setPartnerOverrides] = useState<Record<string, PartnerDef>>({});
  const [extraPartners, setExtraPartners] = useState<PartnerDef[]>([]);
  const [fnOverrides, setFnOverrides] = useState<Record<string, FunctionDef>>({});
  const [importDrafts, setImportDrafts] = useState<Record<string, string>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const [functionDetailLoading, setFunctionDetailLoading] = useState(false);
  const [functionDetailError, setFunctionDetailError] = useState<string | null>(null);

  const partners = useMemo<PartnerDef[]>(() => {
    const list = basePartners.map((item) => partnerOverrides[item.id] ?? item);
    for (const extra of extraPartners) {
      if (!list.some((item) => item.id === extra.id)) list.push(partnerOverrides[extra.id] ?? extra);
    }
    return list;
  }, [basePartners, partnerOverrides, extraPartners]);

  const selectablePartners = useMemo<PartnerDef[]>(() => {
    const list = [...partners];
    if (props.flagshipPartner && !list.some((item) => item.id === props.flagshipPartner!.id)) {
      list.push(props.flagshipPartner);
    }
    return list;
  }, [partners, props.flagshipPartner]);

  /**
   * One catalogue keyed by functionId. Real server detail (baseFunctions) wins
   * over a local override for the same id only when the base itself is a full
   * detail; brief-only base entries are upgraded by the lazy detail loader.
   */
  const functions = useMemo<FunctionDef[]>(() => {
    const list: FunctionDef[] = [];
    const seen = new Set<string>();
    for (const item of baseFunctions) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      const override = fnOverrides[item.id];
      if (override && (isDetailReady(override) || !isDetailReady(item))) list.push(override);
      else list.push(item);
    }
    for (const extra of extraFunctions) {
      if (seen.has(extra.id)) continue;
      seen.add(extra.id);
      list.push(fnOverrides[extra.id] ?? extra);
    }
    for (const extra of Object.values(fnOverrides)) {
      if (seen.has(extra.id)) continue;
      seen.add(extra.id);
      list.push(extra);
    }
    return list;
  }, [baseFunctions, extraFunctions, fnOverrides]);

  const initialPartnerId = (): string => {
    if (props.initialPartnerId && selectablePartners.some((p) => p.id === props.initialPartnerId)) return props.initialPartnerId;
    const preferred = partners.find((p) => p.id === "designer") ?? partners[0];
    return preferred ? preferred.id : "";
  };

  const [section, setSection] = useState<PartnerLens>(() => initialSection(props.initialLens));
  const [detailPartnerId, setDetailPartnerId] = useState<string | null>(() =>
    props.initialLens === "detail" ? props.initialPartnerId ?? "designer" : null,
  );
  const [selectedFunctionId, setSelectedFunctionId] = useState<string>(props.initialFunctionId ?? "");
  const [galleryEntered, setGalleryEntered] = useState(false);
  const [draftStore, setDraftStore] = useState<DraftStore>({ drafts: {}, saved: {} });
  const [leaveGuard, setLeaveGuard] = useState<LeaveGuardState | null>(null);
  const leaveGuardRef = useRef<LeaveGuardState | null>(null);
  leaveGuardRef.current = leaveGuard;
  const [detailGuard, setDetailGuard] = useState<DetailDraftGuard | null>(null);
  const detailGuardRef = useRef<DetailDraftGuard | null>(null);
  detailGuardRef.current = detailGuard;
  const [partnerEditor, setPartnerEditor] = useState<{ readonly mode: "create" } | { readonly mode: "edit"; readonly partner: PartnerDef } | null>(null);
  const [backdropPartner, setBackdropPartner] = useState<PartnerDef | null>(null);
  const [navNotice, setNavNotice] = useState<string | null>(null);
  const [detailSeed, setDetailSeed] = useState<{ readonly lens: "functions" | "memory" | "perm"; readonly receipts: boolean; readonly nonce: number }>({
    lens: "functions",
    receipts: false,
    nonce: 0,
  });

  const detailPartner = detailPartnerId ? selectablePartners.find((p) => p.id === detailPartnerId) ?? null : null;
  const partner =
    detailPartner
    ?? selectablePartners.find((p) => p.id === (props.initialPartnerId ?? ""))
    ?? partners[0]
    ?? selectablePartners[0]
    ?? null;
  const activeFunction: FunctionDef | null = selectedFunctionId
    ? functions.find((item) => item.id === selectedFunctionId) ?? null
    : null;

  /** Real active mounts for this partner, from GET /bots mountedFunctions. */
  const mountedIdsFor = useCallback(
    (partnerId: string, candidate: FunctionDef): readonly string[] => {
      const fromMounts = props.mountsByPartner?.[partnerId];
      if (fromMounts) return fromMounts;
      // Direct component callers without bot data: fall back to the legacy bucket.
      return candidate.partnerId === partnerId ? [candidate.id] : [];
    },
    [props.mountsByPartner],
  );

  const representativeFor = useCallback(
    (partnerId: string): FunctionDef | null => {
      const list = functions.filter((fn) => mountedIdsFor(partnerId, fn).includes(fn.id));
      if (list.length === 0) return functions[0] ?? null;
      return list.find((fn) => fn.status === "published") ?? list[0] ?? null;
    },
    [functions, mountedIdsFor],
  );

  // Pick a real default function when entering「全部职能」without an explicit selection.
  useEffect(() => {
    if (section !== "functions" || selectedFunctionId) return;
    if (functions.length === 0) return;
    const preferred = representativeFor(partner?.id ?? "") ?? functions[0] ?? null;
    if (preferred) setSelectedFunctionId(preferred.id);
  }, [section, selectedFunctionId, functions, partner?.id, representativeFor]);

  // Old initialLens="revision" without initialFunctionId: select the partner representative.
  const initialSelectionDoneRef = useRef(false);
  useEffect(() => {
    if (initialSelectionDoneRef.current) return;
    if (section !== "functions" || selectedFunctionId || functions.length === 0) return;
    initialSelectionDoneRef.current = true;
    const preferred = representativeFor(props.initialPartnerId ?? partner?.id ?? "") ?? functions[0] ?? null;
    if (preferred) setSelectedFunctionId(preferred.id);
  }, [section, selectedFunctionId, functions, partner?.id, props.initialPartnerId, representativeFor]);

  // Lazy-load the full detail for brief-only catalogue entries (unmounted functions included).
  const activeReady = activeFunction ? isDetailReady(activeFunction) : false;
  useEffect(() => {
    if (!activeFunction || activeReady) {
      setFunctionDetailLoading(false);
      setFunctionDetailError(null);
      return undefined;
    }
    const cmd = props.reloadFunctionCommand;
    if (!cmd) {
      setFunctionDetailLoading(false);
      return undefined;
    }
    let cancelled = false;
    setFunctionDetailLoading(true);
    setFunctionDetailError(null);
    Promise.resolve()
      .then(() => cmd(activeFunction.id))
      .then((updated) => {
        if (cancelled) return;
        if (updated) {
          setFnOverrides((prev) => ({ ...prev, [updated.id]: updated }));
        } else {
          setFunctionDetailError("未能读取这条职能的详情，请重试。");
        }
      })
      .catch((error) => {
        if (!cancelled) setFunctionDetailError(apiErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setFunctionDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeFunction, activeReady, props.reloadFunctionCommand, retryNonce]);

  // Sync server baselines for clean drafts; keep dirty buffers untouched.
  useEffect(() => {
    setDraftStore((prev) => reconcileDraftBaselineStore(prev, functions));
  }, [functions]);

  const activeDraft: FunctionDraftState | null = activeFunction
    ? draftStore.drafts[activeFunction.id] ?? draftFromFunction(activeFunction)
    : null;
  const activeSavedDraft: FunctionDraftState | null = activeFunction
    ? draftStore.saved[activeFunction.id] ?? draftFromFunction(activeFunction)
    : null;
  const revisionDirty =
    section === "functions" && activeReady && Boolean(activeDraft && activeSavedDraft && !draftsEqual(activeDraft, activeSavedDraft));
  const detailDirty = detailPartnerId !== null && detailGuard?.dirty === true;
  const activeDirty = revisionDirty || detailDirty;

  const sectionRef = useRef(section);
  sectionRef.current = section;
  const detailPartnerIdRef = useRef<string | null>(detailPartnerId);
  detailPartnerIdRef.current = detailPartnerId;
  const dirtyRef = useRef(false);
  dirtyRef.current = activeDirty;
  const revisionDirtyRef = useRef(false);
  revisionDirtyRef.current = revisionDirty;
  const activeFunctionRef = useRef<FunctionDef | null>(activeFunction);
  activeFunctionRef.current = activeFunction;
  const activeDraftRef = useRef<FunctionDraftState | null>(activeDraft);
  activeDraftRef.current = activeDraft;
  const activeSavedDraftRef = useRef<FunctionDraftState | null>(activeSavedDraft);
  activeSavedDraftRef.current = activeSavedDraft;

  const requestLeave = useCallback(
    (action: (draftOverride?: FunctionDraftState) => void, reason = "离开当前修订草稿", onCancel?: () => void): void => {
      let source: "revision" | "detail" | null = null;
      if (sectionRef.current === "functions" && revisionDirtyRef.current) source = "revision";
      else if (detailPartnerIdRef.current !== null && detailGuardRef.current?.dirty) source = "detail";
      if (!source) {
        action();
        return;
      }
      // A new guarded navigation supersedes a still-open guard: acknowledge the
      // previous source (so a deep-link seq is never left hanging) before replace.
      const previous = leaveGuardRef.current;
      if (previous?.onCancel) {
        try {
          previous.onCancel();
        } catch {
          /* the previous navigation acknowledgement must not block the new one */
        }
      }
      const detailLabel = detailGuardRef.current?.label ?? "长期设定";
      const next: LeaveGuardState = {
        action,
        reason,
        busy: false,
        error: null,
        onCancel,
        source,
        saveLabel: source === "detail" ? "保存设定并离开" : "保存草稿并离开",
        hint:
          source === "detail"
            ? `「保存设定并离开」会先把「${detailLabel}」保存到真实长期记忆，保存成功后才离开；「放弃修改并离开」会恢复最近一次已保存内容。`
            : undefined,
      };
      leaveGuardRef.current = next;
      setLeaveGuard(next);
    },
    [],
  );
  const requestLeaveRef = useRef(requestLeave);
  requestLeaveRef.current = requestLeave;

  useEffect(() => {
    const reg = props.guardRegistry;
    if (!reg) return undefined;
    const handle: LeaveGuardHandle = {
      isDirty: () => dirtyRef.current,
      requestLeave: (action, reason) => requestLeaveRef.current(action, reason),
    };
    reg.current = handle;
    return () => {
      if (reg.current === handle) reg.current = null;
    };
  }, [props.guardRegistry]);

  useEffect(() => {
    const register = props.registerLeaveGuard;
    if (!register) return undefined;
    const dispose = register((proceed, reason) => {
      requestLeaveRef.current(proceed, reason ?? "离开伙伴页");
    });
    return typeof dispose === "function" ? dispose : undefined;
  }, [props.registerLeaveGuard]);

  // Leaving the partners top-level page closes the dialog (dirty drafts were
  // already guarded by the shell through registerLeaveGuard before isActive flips).
  useEffect(() => {
    if (props.isActive !== false) return;
    setDetailPartnerId(null);
    setNavNotice(null);
  }, [props.isActive]);

  // ---- Apply command results to the local view model -----------------------
  const applyServerFunction = useCallback(
    (updated: FunctionDef, opts?: { readonly preserveDraft?: boolean }): void => {
      setFnOverrides((prev) => {
        const cur = prev[updated.id];
        if (cur && cur === updated) return prev;
        return { ...prev, [updated.id]: updated };
      });
      setDraftStore((prev) => {
        const serverDraft = draftFromFunction(updated);
        const cur = prev.drafts[updated.id];
        const curSaved = prev.saved[updated.id];
        const dirty = Boolean(cur && curSaved && !draftsEqual(cur, curSaved));
        if (opts?.preserveDraft && dirty && cur && curSaved) {
          // Keep unsaved human edits, refresh the function-level case list from the server.
          return {
            drafts: { ...prev.drafts, [updated.id]: { ...cur, tests: serverDraft.tests.map((t) => ({ ...t })) } },
            saved: { ...prev.saved, [updated.id]: { ...curSaved, tests: serverDraft.tests.map((t) => ({ ...t })) } },
          };
        }
        return {
          drafts: { ...prev.drafts, [updated.id]: cloneDraftState(serverDraft) },
          saved: { ...prev.saved, [updated.id]: cloneDraftState(serverDraft) },
        };
      });
    },
    [],
  );

  const saveDraftFor = useCallback(
    async (fnId: string, next: FunctionDraftState): Promise<void> => {
      const cmd = props.saveDraftCommand;
      if (!cmd) throw new Error("未连接真实保存接口，无法保存草稿");
      const updated = await cmd(fnId, cloneDraftState(next));
      applyServerFunction(updated);
    },
    [applyServerFunction, props.saveDraftCommand],
  );

  const submitReviewFor = useCallback(
    async (fnId: string, next: FunctionDraftState): Promise<void> => {
      const cmd = props.submitReviewCommand;
      if (!cmd) throw new Error("未连接真实提交接口，无法提交审阅");
      const updated = await cmd(fnId, cloneDraftState(next));
      applyServerFunction(updated);
    },
    [applyServerFunction, props.submitReviewCommand],
  );

  const publishFor = useCallback(
    async (approval: PublishApproval): Promise<void> => {
      const cmd = props.publishCommand;
      if (!cmd) throw new Error("未连接真实发布接口，无法发布");
      const draft = approval.draft ?? activeDraftRef.current;
      if (!draft) throw new Error("当前没有可发布的修订草稿");
      const updated = await cmd(approval.functionId, cloneDraftState(draft));
      applyServerFunction(updated);
    },
    [applyServerFunction, props.publishCommand],
  );

  const newRevisionFor = useCallback(
    async (fnId: string, next: FunctionDraftState): Promise<void> => {
      const cmd = props.newRevisionCommand;
      if (!cmd) throw new Error("未连接真实修订接口，无法新建修订");
      const updated = await cmd(fnId, cloneDraftState(next));
      applyServerFunction(updated);
    },
    [applyServerFunction, props.newRevisionCommand],
  );

  const rollbackFor = useCallback(
    async (fnId: string, targetRevisionId: string, reason: string): Promise<void> => {
      const cmd = props.rollbackCommand;
      if (!cmd) throw new Error("未连接真实回滚接口，无法回滚线上版本");
      const updated = await cmd(fnId, targetRevisionId, reason);
      applyServerFunction(updated);
    },
    [applyServerFunction, props.rollbackCommand],
  );

  const recordOutcomeFor = useCallback(
    async (fnId: string, input: { success: boolean; revisionId: string | null; note: string }): Promise<void> => {
      const cmd = props.recordOutcomeCommand;
      if (!cmd) throw new Error("未连接真实试用登记接口");
      const updated = await cmd(fnId, input);
      applyServerFunction(updated, { preserveDraft: true });
    },
    [applyServerFunction, props.recordOutcomeCommand],
  );

  const addCaseFor = useCallback(
    async (fnId: string, input: CaseInput): Promise<void> => {
      const cmd = props.addCaseCommand;
      if (!cmd) throw new Error("未连接真实测试题接口");
      const updated = await cmd(fnId, input);
      applyServerFunction(updated, { preserveDraft: true });
    },
    [applyServerFunction, props.addCaseCommand],
  );

  const mergeFunctionsFor = useCallback(
    async (targetId: string, sourceIds: string[], whyChange: string, draft: FunctionDraftState): Promise<void> => {
      const cmd = props.mergeFunctionsCommand;
      if (!cmd) throw new Error("未连接真实合并接口");
      const updated = await cmd(targetId, sourceIds, whyChange, cloneDraftState(draft));
      applyServerFunction(updated);
    },
    [applyServerFunction, props.mergeFunctionsCommand],
  );

  const reloadFunctionFor = useCallback(
    async (fnId: string): Promise<FunctionDef | null> => {
      const cmd = props.reloadFunctionCommand;
      if (!cmd) return null;
      const updated = await cmd(fnId);
      if (updated) applyServerFunction(updated);
      return updated ?? null;
    },
    [applyServerFunction, props.reloadFunctionCommand],
  );

  const createFunctionFor = useCallback(
    async (target: PartnerDef, input: CreateFunctionInput): Promise<void> => {
      const cmd = props.createFunctionCommand;
      if (!cmd) throw new Error("未连接真实新建职能接口");
      const created = await cmd(target, input);
      if (created) {
        applyServerFunction(created);
        setDetailPartnerId(null);
        setSection("functions");
        setSelectedFunctionId(created.id);
        setNavNotice(null);
      }
    },
    [applyServerFunction, props.createFunctionCommand],
  );

  const importFunctionFor = useCallback(
    async (target: PartnerDef, raw: string): Promise<FunctionDef | void> => {
      const cmd = props.importFunctionCommand;
      if (!cmd) throw new Error("未连接真实导入职能接口");
      const imported = await cmd(target, raw);
      if (imported) applyServerFunction(imported);
      return imported;
    },
    [applyServerFunction, props.importFunctionCommand],
  );

  const createPartnerFor = useCallback(
    async (input: PartnerCreateInput): Promise<void> => {
      const cmd = props.createPartnerCommand;
      if (!cmd) throw new Error("未连接真实新建伙伴接口");
      const created = await cmd(input);
      if (created) {
        setExtraPartners((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      }
    },
    [props.createPartnerCommand],
  );

  const updatePartnerFor = useCallback(
    async (target: PartnerDef, input: PartnerUpdateInput): Promise<void> => {
      const cmd = props.updatePartnerCommand;
      if (!cmd) throw new Error("未连接真实伙伴资料接口");
      const updated = await cmd(target, input);
      if (updated) setPartnerOverrides((prev) => ({ ...prev, [updated.id]: updated }));
    },
    [props.updatePartnerCommand],
  );

  // ---- Section / dialog navigation -----------------------------------------
  const openPartnerDialog = useCallback(
    (
      nextPartnerId: string,
      opts?: {
        readonly seedLens?: "functions" | "memory" | "perm";
        readonly receipts?: boolean;
        readonly keepSection?: boolean;
        readonly reason?: string;
      },
    ): void => {
      const action = (): void => {
        if (!opts?.keepSection) setSection("all");
        setDetailPartnerId(nextPartnerId);
        setDetailSeed((prev) => ({
          lens: opts?.seedLens ?? "functions",
          receipts: opts?.receipts ?? false,
          nonce: prev.nonce + 1,
        }));
        setNavNotice(null);
      };
      const reason = opts?.reason ?? "打开伙伴详情";
      if (sectionRef.current === "functions" && revisionDirtyRef.current) {
        requestLeaveRef.current(action, reason);
        return;
      }
      if (detailPartnerIdRef.current !== null && detailPartnerIdRef.current !== nextPartnerId && detailGuardRef.current?.dirty) {
        requestLeaveRef.current(action, reason);
        return;
      }
      action();
    },
    [],
  );

  const closePartnerDialog = useCallback((): boolean => {
    if (detailPartnerIdRef.current === null) return true;
    if (detailGuardRef.current?.dirty) {
      requestLeaveRef.current(() => setDetailPartnerId(null), "关闭伙伴详情");
      return false;
    }
    setDetailPartnerId(null);
    return true;
  }, []);

  const openRevision = useCallback((nextPartnerId: string, nextFunctionId: string): void => {
    const action = (): void => {
      if (detailPartnerIdRef.current !== null) {
        setDetailPartnerId(null);
        setDetailSeed((prev) => ({ ...prev, nonce: prev.nonce + 1 }));
      }
      setSection("functions");
      setSelectedFunctionId(nextFunctionId);
      setNavNotice(null);
    };
    if (detailPartnerIdRef.current !== null && detailGuardRef.current?.dirty) {
      requestLeaveRef.current(action, "打开职能处理");
      return;
    }
    const currentFn = activeFunctionRef.current;
    if (sectionRef.current === "functions" && revisionDirtyRef.current && (!currentFn || nextFunctionId !== currentFn.id)) {
      requestLeaveRef.current(action, "切换到另一条职能");
      return;
    }
    void nextPartnerId;
    action();
  }, []);

  const selectFunction = useCallback((nextFunctionId: string): void => {
    if (nextFunctionId === activeFunctionRef.current?.id) return;
    if (sectionRef.current === "functions" && revisionDirtyRef.current) {
      requestLeaveRef.current(() => {
        setSelectedFunctionId(nextFunctionId);
        setNavNotice(null);
      }, "切换到另一条职能");
      return;
    }
    setSelectedFunctionId(nextFunctionId);
    setNavNotice(null);
  }, []);

  const selectLens = (next: PartnerLens): void => {
    if (next === section && detailPartnerId === null) return;
    const action = (): void => {
      if (next === "functions" && section === "all") setGalleryEntered(true);
      if (next === "all") {
        setDetailPartnerId(null);
        setSection("all");
        return;
      }
      setDetailPartnerId(null);
      if (!selectedFunctionId && functions.length > 0) {
        const preferred = representativeFor(partner?.id ?? "") ?? functions[0] ?? null;
        if (preferred) setSelectedFunctionId(preferred.id);
      }
      setSection("functions");
    };
    const needsGuard =
      (section === "functions" && revisionDirtyRef.current) || (detailPartnerId !== null && detailGuardRef.current?.dirty === true);
    if (needsGuard) {
      const label = LENS_ITEMS.find((item) => item.id === next)?.label ?? "其他页面";
      requestLeave(action, `切换到「${label}」`);
      return;
    }
    action();
  };

  // ---- Nav target (deep link) ----------------------------------------------
  const lastNavSeqRef = useRef<number | null>(null);
  useEffect(() => {
    const target = props.navTarget;
    if (!target || lastNavSeqRef.current === target.seq) return;
    if (loading) return; // wait until real data arrives
    lastNavSeqRef.current = target.seq;
    const ack = (): void => props.onNavTargetHandled?.(target.seq);
    const found = selectablePartners.find((item) => item.botId === target.botId);
    const seedForTarget = (tab: PartnersNavTarget["tab"]): { lens: "functions" | "memory" | "perm"; receipts: boolean } => ({
      lens: tab === "overview" ? "memory" : tab === "permissions" ? "perm" : "functions",
      receipts: tab === "sessions",
    });

    const apply = async (): Promise<void> => {
      setNavNotice(null);
      const wantedFunctionId = target.functionId?.trim() ?? "";

      if (wantedFunctionId) {
        const existsAnywhere =
          functions.some((item) => item.id === wantedFunctionId)
          || extraFunctions.some((item) => item.id === wantedFunctionId);
        let wantedFunction =
          functions.find((item) => item.id === wantedFunctionId)
          ?? extraFunctions.find((item) => item.id === wantedFunctionId)
          ?? undefined;
        let reloadError: string | null = null;
        // A brief-only entry still needs the real detail before the workshop can run.
        if ((!wantedFunction || !isDetailReady(wantedFunction)) && props.reloadFunctionCommand) {
          try {
            const fresh = await reloadFunctionFor(wantedFunctionId);
            if (fresh) wantedFunction = fresh;
          } catch (error) {
            reloadError = apiErrorMessage(error);
          }
        }
        if (wantedFunction) {
          setFnOverrides((prev) => ({ ...prev, [wantedFunction!.id]: wantedFunction! }));
          setDetailPartnerId(null);
          setSelectedFunctionId(wantedFunction.id);
          setSection("functions");
          setFunctionDetailError(null);
          ack();
          return;
        }
        // Honest fallback for a function that really does not exist: open the resolved
        // partner's detail (a real dialog) and report the real reason, never a wrong workshop.
        if (found) {
          setSection("all");
          setDetailPartnerId(found.id);
          setDetailSeed((prev) => ({ ...seedForTarget(target.tab), nonce: prev.nonce + 1 }));
          setNavNotice(
            existsAnywhere && reloadError
              ? `读取职能详情失败：${reloadError}`
              : "该职能暂未关联到具体伙伴（未找到对应职能）",
          );
          ack();
          return;
        }
        setNavNotice(`未找到这位伙伴（${target.botId || "缺少伙伴编号"}）`);
        ack();
        return;
      }

      if (!found) {
        setNavNotice(`未找到这位伙伴（${target.botId || "缺少伙伴编号"}）`);
        ack();
        return;
      }
      setSection("all");
      setDetailPartnerId(found.id);
      setDetailSeed((prev) => ({ ...seedForTarget(target.tab), nonce: prev.nonce + 1 }));
      ack();
    };
    if (dirtyRef.current) {
      requestLeaveRef.current(apply, "查看指定伙伴", ack);
    } else {
      void apply();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.navTarget, loading, partners, functions, extraFunctions]);

  // ---- Leave guard handlers -------------------------------------------------
  const cancelLeaveGuard = (): void => {
    const pending = leaveGuardRef.current ?? leaveGuard;
    leaveGuardRef.current = null;
    setLeaveGuard(null);
    pending?.onCancel?.();
  };

  const confirmGuardSaveAndLeave = async (): Promise<void> => {
    const pending = leaveGuardRef.current ?? leaveGuard;
    const fn = activeFunctionRef.current;
    const draft = activeDraftRef.current;
    if (!pending) return;
    if (pending.source === "detail") {
      const guard = detailGuardRef.current;
      if (!guard?.dirty) {
        leaveGuardRef.current = null;
        setLeaveGuard(null);
        pending.action();
        return;
      }
      const busyState: LeaveGuardState = { ...pending, busy: true, error: null };
      leaveGuardRef.current = busyState;
      setLeaveGuard(busyState);
      const result = await guard.save();
      if (!result.ok) {
        const failedState: LeaveGuardState = { ...pending, busy: false, error: result.error ?? "保存失败" };
        leaveGuardRef.current = failedState;
        setLeaveGuard(failedState);
        return;
      }
      leaveGuardRef.current = null;
      setLeaveGuard(null);
      pending.action();
      return;
    }
    if (!fn || !draft) {
      const failedState: LeaveGuardState = { ...pending, error: "当前没有可保存的职能草稿" };
      leaveGuardRef.current = failedState;
      setLeaveGuard(failedState);
      return;
    }
    const busyState: LeaveGuardState = { ...pending, busy: true, error: null };
    leaveGuardRef.current = busyState;
    setLeaveGuard(busyState);
    try {
      await saveDraftFor(fn.id, draft);
    } catch (error) {
      const failedState: LeaveGuardState = { ...pending, busy: false, error: apiErrorMessage(error) };
      leaveGuardRef.current = failedState;
      setLeaveGuard(failedState);
      return;
    }
    leaveGuardRef.current = null;
    setLeaveGuard(null);
    pending.action(cloneDraftState(draft));
  };

  const confirmGuardDiscardAndLeave = (): void => {
    const pending = leaveGuardRef.current ?? leaveGuard;
    const fn = activeFunctionRef.current;
    if (!pending) return;
    const baseline = activeSavedDraftRef.current ? cloneDraftState(activeSavedDraftRef.current) : undefined;
    if (pending.source === "detail") {
      detailGuardRef.current?.discard();
    } else if (fn) {
      setDraftStore((prev) => {
        const base = prev.saved[fn.id];
        if (!base) return prev;
        return { drafts: { ...prev.drafts, [fn.id]: cloneDraftState(base) }, saved: prev.saved };
      });
    }
    leaveGuardRef.current = null;
    setLeaveGuard(null);
    pending.action(baseline);
  };

  const publishedCount = countPublished(functions);

  /** Real owner/mounted partner for a function: used for the palette +「伙伴详情」entry. */
  const partnerForFunction = useCallback(
    (fn: FunctionDef): PartnerDef | null => {
      for (const candidate of selectablePartners) {
        const ids = props.mountsByPartner?.[candidate.id];
        if (ids?.includes(fn.id)) return candidate;
      }
      if (fn.botId) {
        const owned = selectablePartners.find((item) => item.botId === fn.botId);
        if (owned) return owned;
      }
      const legacy = selectablePartners.find((item) => item.id === fn.partnerId);
      if (legacy) return legacy;
      if (props.mountsByPartner === undefined) return selectablePartners[0] ?? null;
      return selectablePartners[0] ?? null;
    },
    [props.mountsByPartner, selectablePartners],
  );

  const openOwnerPartner = useCallback(
    (fn: FunctionDef): void => {
      const owner = partnerForFunction(fn);
      if (!owner) return;
      openPartnerDialog(owner.id, { seedLens: "functions", keepSection: true, reason: "查看伙伴详情" });
    },
    [openPartnerDialog, partnerForFunction],
  );

  const mountedCountFor = (fn: FunctionDef): number => {
    if (props.mountsByPartner) {
      let count = 0;
      for (const ids of Object.values(props.mountsByPartner)) {
        if (ids.includes(fn.id)) count += 1;
      }
      return count;
    }
    if (fn.detailLoaded === true) return fn.mountedBots?.length ?? fn.mountedBotCount ?? 0;
    return fn.mountedBotCount ?? 0;
  };

  const showDetailNoticeInDialog = detailPartner !== null && navNotice !== null;
  const functionDetailOwner = activeFunction ? partnerForFunction(activeFunction) : null;

  let mainBody: ReactElement;
  if (section === "all") {
    mainBody = (
      <PartnerGallery
        partners={partners}
        flagshipPartner={props.flagshipPartner ?? null}
        functions={functions}
        mountsByPartner={props.mountsByPartner}
        playEntrance={!galleryEntered}
        onOpenPartner={(nextPartnerId) => openPartnerDialog(nextPartnerId)}
        onOpenRevision={openRevision}
        onOpenSheHome={props.onOpenSheHome}
        onCreatePartner={() => setPartnerEditor({ mode: "create" })}
        onOpenBackdrop={(target) => setBackdropPartner(target)}
      />
    );
  } else {
    let detailNode: ReactElement | null = null;
    if (!activeFunction) {
      detailNode = (
        <div className="sfp-empty sfp-empty-page" data-testid="functions-empty-detail">
          从左侧选择一条职能，查看详情、处理修订或登记测试。
        </div>
      );
    } else if (!activeReady) {
      if (functionDetailLoading || !props.reloadFunctionCommand) {
        detailNode = (
          <div className="sfp-loading-wrap" data-testid="function-detail-loading">
            <SfLoading label="正在读取职能详情…" delayMs={80} />
          </div>
        );
      } else if (functionDetailError) {
        detailNode = (
          <div className="sfp-load-error" role="alert" data-testid="function-detail-error">
            <SfAlertIcon size={16} strokeWidth={1.7} />
            <span>读取职能详情失败：{functionDetailError}</span>
            <SfButton size="sm" variant="secondary" data-testid="function-detail-retry" onClick={() => setRetryNonce((n) => n + 1)}>
              重试
            </SfButton>
          </div>
        );
      } else {
        detailNode = (
          <div className="sfp-empty sfp-empty-page" data-testid="functions-empty-detail">
            这条职能还没有可编辑的详情。
          </div>
        );
      }
    } else if (activeDraft && activeSavedDraft) {
      const displayPartner = functionDetailOwner ?? props.flagshipPartner ?? partners[0] ?? null;
      if (displayPartner) {
        const backLabel = functionDetailOwner ? "伙伴详情" : "职能目录";
        detailNode = (
          <FunctionWorkshop
            key={activeFunction.id}
            partner={displayPartner}
            func={activeFunction}
            draft={activeDraft}
            savedDraft={activeSavedDraft}
            publishedSnapshot={activeFunction.publishedSnapshot ?? null}
            allFunctions={functions}
            isActive={props.isActive}
            backLabel={backLabel}
            onDraftChange={(next) => {
              setDraftStore((prev) => ({ drafts: { ...prev.drafts, [activeFunction.id]: cloneDraftState(next) }, saved: prev.saved }));
            }}
            onSaveDraft={(next) => saveDraftFor(activeFunction.id, next)}
            onSubmitReview={(next) => submitReviewFor(activeFunction.id, next)}
            onPublishApproved={publishFor}
            onNewRevision={(next) => newRevisionFor(activeFunction.id, next)}
            onRollback={(targetRevisionId, reason) => rollbackFor(activeFunction.id, targetRevisionId, reason)}
            onRecordOutcome={(input) => recordOutcomeFor(activeFunction.id, input)}
            onAddCase={(input) => addCaseFor(activeFunction.id, input)}
            onDraftAi={props.draftAiCommand ? (input) => props.draftAiCommand!(activeFunction.id, input) : undefined}
            onPollAiTask={props.pollAiTaskCommand}
            onReloadFunction={() => reloadFunctionFor(activeFunction.id)}
            onMergeFunctions={(sourceIds, whyChange, draft) =>
              mergeFunctionsFor(activeFunction.id, sourceIds, whyChange, draft)
            }
            onRequestLeave={(action, reason) => requestLeave(action, reason)}
            onReceipt={props.onReceipt}
            onBack={() => {
              if (functionDetailOwner) {
                openPartnerDialog(functionDetailOwner.id, { seedLens: "functions", keepSection: true, reason: "返回伙伴详情" });
              } else {
                requestLeave(() => setSelectedFunctionId(""), "返回职能目录");
              }
            }}
          />
        );
      }
    }
    mainBody = (
      <FunctionsDirectory
        functions={functions}
        partners={selectablePartners}
        mountsByPartner={props.mountsByPartner}
        mountedCountFor={mountedCountFor}
        selectedFunctionId={selectedFunctionId}
        onSelectFunction={selectFunction}
        onOpenOwnerPartner={() => {
          if (activeFunction) openOwnerPartner(activeFunction);
        }}
        detail={detailNode}
      />
    );
  }

  return (
    <div
      className="sfp-root"
      data-sfp-lens={section}
      data-sfp-detail-open={detailPartnerId !== null ? "true" : "false"}
      data-testid="partners-studio"
    >
      <header className="sfp-pagehead">
        <div className="sfp-pagehead-title">
          <h1 className="sfp-page-title">伙伴</h1>
          <span className="sfp-count" data-testid="partners-count">
            {loading
              ? "正在读取伙伴与职能…"
              : `${partners.length + (props.flagshipPartner ? 1 : 0)} 位伙伴 · ${functions.length} 项职能 · ${publishedCount} 项已发布`}
          </span>
        </div>
        <nav className="sfp-lens-tabs" role="tablist" aria-label="伙伴与职能">
          {LENS_ITEMS.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? "true" : "false"}
                className="sfp-lens-tab"
                data-testid={`lens-${item.id}`}
                onClick={() => selectLens(item.id)}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
        <div className="sfp-pagehead-right">
          <span className="sfp-preview-dot" aria-hidden="true" />
          <span>本机实时数据 · 保存与发布以服务端返回为准</span>
        </div>
      </header>

      {navNotice && !showDetailNoticeInDialog ? (
        <div className="sfp-ws-feedback sfp-nav-notice" role="status" data-testid="nav-notice">
          <SfAlertIcon size={15} strokeWidth={1.6} />
          <span>{navNotice}</span>
        </div>
      ) : null}

      {disconnected ? (
        <div className="sfp-loading-wrap" data-testid="partners-disconnected">
          <div>
            <SfLoading label="正在等待真实数据通道…" delayMs={120} />
            <p className="sfp-muted-hint">
              伙伴数据由本机服务实时提供；请通过 LivePartnersPage 挂载本页，或传入实时读取的伙伴与职能数据。
            </p>
          </div>
        </div>
      ) : loading ? (
        <div className="sfp-loading-wrap" data-testid="partners-loading">
          <SfLoading label="正在读取伙伴与职能…" delayMs={120} />
        </div>
      ) : props.loadError && basePartners.length === 0 ? (
        <div className="sfp-load-error" role="alert" data-testid="partners-load-error">
          <SfAlertIcon size={16} strokeWidth={1.7} />
          <span>读取失败：{props.loadError}</span>
          {props.onRetry ? (
            <SfButton size="sm" variant="secondary" data-testid="partners-retry-btn" onClick={props.onRetry}>
              重试
            </SfButton>
          ) : null}
        </div>
      ) : (
        <div className="sfp-stage">{mainBody}</div>
      )}

      {detailPartner ? (
        <SfDialog
          open
          layoutKind="workspace"
          width={1080}
          title={`${detailPartner.name} · 伙伴详情`}
          subtitle="人设、记忆与权限摘要；职能的挂载与卸载由这里承担"
          data-testid="partner-detail-dialog"
          className={`sfp-scope sfp-partner-dialog-root sfp-part-${detailPartner.id}`}
          panelClassName="sfp-partner-dialog-panel"
          onRequestClose={() => {
            closePartnerDialog();
            return false;
          }}
          onClose={() => {
            setDetailPartnerId(null);
          }}
          footer={
            <SfButton
              size="sm"
              variant="primary"
              data-testid="partner-detail-done-btn"
              onClick={() => {
                closePartnerDialog();
              }}
            >
              完成
            </SfButton>
          }
        >
          {showDetailNoticeInDialog ? (
            <div className="sfp-ws-feedback sfp-dialog-nav-notice" role="status" data-testid="nav-notice">
              <SfAlertIcon size={15} strokeWidth={1.6} />
              <span>{navNotice}</span>
            </div>
          ) : null}
          <PartnerDetail
            key={`${detailPartner.id}-${detailSeed.nonce}`}
            partner={detailPartner}
            partners={partners}
            functions={functions}
            allFunctions={functions}
            mountsByPartner={props.mountsByPartner}
            inDialog
            initialLens={detailSeed.lens}
            autoOpenReceipts={detailSeed.receipts}
            positions={props.positions?.[detailPartner.botId] ?? []}
            onGuardStateChange={setDetailGuard}
            importRaw={importDrafts[detailPartner.id] ?? ""}
            onImportRawChange={(value) => setImportDrafts((prev) => ({ ...prev, [detailPartner.id]: value }))}
            onBack={() => {
              closePartnerDialog();
            }}
            onOpenRevision={openRevision}
            onCreateFunction={createFunctionFor}
            onImportFunction={importFunctionFor}
            onEditPartner={(target) => setPartnerEditor({ mode: "edit", partner: target })}
            onOpenBackdrop={(target) => setBackdropPartner(target)}
            onRequestSettings={(nextSection, nextAnchor) => {
              const fallback = props.onOpenSettings
                ? (sec?: string, anchor?: string) => {
                    if (anchor) props.onOpenSettings?.(sec, anchor);
                    else props.onOpenSettings?.(sec);
                  }
                : props.onRequestSettings
                  ? () => props.onRequestSettings?.()
                  : undefined;
              if (!fallback) return;
              const run = (): void => {
                fallback(nextSection, nextAnchor);
              };
              if (detailGuardRef.current?.dirty) requestLeave(run, "前往设置");
              else run();
            }}
            onMountFunction={
              props.mountFunctionCommand && detailPartner
                ? async (_partner, functionId) => {
                    await props.mountFunctionCommand!(detailPartner.botId, functionId);
                  }
                : undefined
            }
            onUnmountFunction={
              props.unmountFunctionCommand && detailPartner
                ? async (_partner, functionId) => {
                    await props.unmountFunctionCommand!(detailPartner.botId, functionId);
                  }
                : undefined
            }
            loadMemory={props.loadMemoryCommand}
            readLongTerm={props.readLongTermCommand}
            saveLongTerm={props.saveLongTermCommand}
            setMemoryVisibility={props.setMemoryVisibilityCommand}
            loadPolicies={props.loadPoliciesCommand}
            loadReceipts={props.loadReceiptsCommand}
            onOpenProjectField={(projectKey, view) => {
              if (!props.onOpenProjectField) return;
              const target = props.onOpenProjectField;
              const run = (): void => {
                target(projectKey, view);
              };
              if (detailGuardRef.current?.dirty) requestLeave(run, "前往现场");
              else run();
            }}
          />
        </SfDialog>
      ) : null}

      <LeaveGuardDialog
        open={leaveGuard !== null}
        reason={leaveGuard?.reason ?? "离开当前修订草稿"}
        partnerName={detailPartner?.name ?? partner?.name ?? "伙伴"}
        functionName={leaveGuard?.source === "detail" ? "人设与记忆" : activeFunction?.name ?? "当前职能"}
        busy={leaveGuard?.busy === true}
        error={leaveGuard?.error ?? null}
        saveLabel={leaveGuard?.saveLabel}
        hint={leaveGuard?.hint}
        onCancel={cancelLeaveGuard}
        onSaveAndLeave={() => {
          void confirmGuardSaveAndLeave();
        }}
        onDiscardAndLeave={confirmGuardDiscardAndLeave}
      />

      {partnerEditor ? (
        <PartnerEditorDialog
          mode={partnerEditor.mode}
          partner={partnerEditor.mode === "edit" ? partnerEditor.partner : null}
          onClose={() => setPartnerEditor(null)}
          onCreate={async (input) => {
            await createPartnerFor(input);
            setPartnerEditor(null);
          }}
          onUpdate={async (target, input) => {
            await updatePartnerFor(target, input);
            setPartnerEditor(null);
          }}
        />
      ) : null}

      {backdropPartner ? (
        <PartnerBackdropDialog partner={backdropPartner} onClose={() => setBackdropPartner(null)} />
      ) : null}
    </div>
  );
}
