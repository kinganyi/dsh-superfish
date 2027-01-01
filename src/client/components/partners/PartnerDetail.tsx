/**
 * PartnerDetail — lens ②「伙伴详情」.
 *
 * Identity banner with real avatar + name + intro + edit profile (role contract
 * three fields live in PartnerEditorDialog) and three original capability lenses:
 * 职能库 / 人设与记忆 / 权限摘要.
 *
 * Every write is awaited against a real callback; success is only shown after
 * the backend accepts and the failure keeps the draft with the real error text.
 * Positions are read-only tags from real membership data, never a fake global
 * role selector.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfPlusIcon, SfTextarea, SfSwitch } from "../ui/index.ts";
import { SfLoading } from "../SfLoading.tsx";
import { CraftArt } from "./CraftArt.tsx";
import { CraftSeal } from "./CraftSeal.tsx";
import { PartnerAvatar } from "./PartnerAvatar.tsx";
import { PartnerAvatarEditor } from "./PartnerAvatarEditor.tsx";
import { ReceiptList } from "./ReceiptList.tsx";
import { apiErrorCode, apiErrorMessage } from "./livePartnersApi.ts";
import { scopeLabel } from "./livePartnersMapper.ts";
import type {
  CreateFunctionInput,
  DetailDraftGuard,
  LongTermSaveInput,
  MemoryItemView,
  PartnerMemoryView,
  PartnerPositionView,
  PermissionRowWithMeta,
  ReceiptRow,
} from "./livePartnersTypes.ts";
import {
  BACKEND_FUNCTION_STATUS_LABEL,
  DETAIL_LENS_ITEMS,
  FUNCTION_STATUS_LABEL,
  PERMISSION_STATE_LABEL,
  type DetailLens,
  type FunctionDef,
  type FunctionStatus,
  type PartnerDef,
} from "./model.ts";
import { usePartnersStyles } from "./partnersStyles.ts";

export interface PartnerDetailProps {
  readonly partner: PartnerDef;
  readonly partners?: readonly PartnerDef[];
  readonly functions: readonly FunctionDef[];
  /** Full function catalogue used by the「挂载职能」picker (defaults to `functions`). */
  readonly allFunctions?: readonly FunctionDef[];
  /** Real active mounts: PartnerDef.id -> functionIds. When provided it is authoritative. */
  readonly mountsByPartner?: Readonly<Record<string, readonly string[]>>;
  /** Rendered inside the unified partner-detail dialog (hides page-only back / filler rows). */
  readonly inDialog?: boolean;
  /** Real owner-only mount commands; the UI only reports success after they resolve. */
  readonly onMountFunction?: (partner: PartnerDef, functionId: string) => Promise<void>;
  readonly onUnmountFunction?: (partner: PartnerDef, functionId: string) => Promise<void>;
  readonly initialLens?: DetailLens;
  readonly autoOpenReceipts?: boolean;
  readonly onBack: () => void;
  readonly onOpenRevision: (partnerId: string, functionId: string) => void;
  readonly onCreateFunction: (partner: PartnerDef, input: CreateFunctionInput) => Promise<void>;
  readonly onImportFunction: (partner: PartnerDef, raw: string) => Promise<FunctionDef | void>;
  readonly onEditPartner: (partner: PartnerDef) => void;
  readonly onRequestSettings?: (section?: string, anchor?: string) => void;
  readonly loadMemory?: (botId: string) => Promise<PartnerMemoryView>;
  readonly readLongTerm?: (botId: string, memoryId: string) => Promise<{ title: string; body: string; updatedAt: string }>;
  readonly saveLongTerm?: (botId: string, input: LongTermSaveInput) => Promise<{ entryId?: string } | void>;
  readonly setMemoryVisibility?: (entryId: string, aiVisible: boolean) => Promise<void>;
  readonly loadPolicies?: (botId: string) => Promise<PermissionRowWithMeta[]>;
  readonly loadReceipts?: (botId: string) => Promise<ReceiptRow[]>;
  readonly onGuardStateChange?: (guard: DetailDraftGuard | null) => void;
  readonly importRaw?: string;
  readonly onImportRawChange?: (value: string) => void;
  readonly onOpenProjectField?: (projectKey: string, view?: "settings" | "materials") => void;
  readonly onOpenBackdrop?: (partner: PartnerDef) => void;
  /** Optional read-only real membership tags (project name + role label). */
  readonly positions?: readonly PartnerPositionView[];
}

type FnFilter = "all" | FunctionStatus;

const FILTERS: readonly { readonly id: FnFilter; readonly label: string }[] = [
  { id: "all", label: "全部" },
  { id: "published", label: "已发布" },
  { id: "review", label: "审阅中" },
  { id: "draft", label: "草稿及其他" },
];

function cardTags(item: FunctionDef): readonly string[] {
  const tags: string[] = [];
  if (item.status === "review") {
    tags.push(`审阅中 v${item.draftVersion}`);
  } else if (item.publishedVersion > 0) {
    tags.push(`已发布 v${item.publishedVersion}`);
  } else {
    // Unpublished draft: this single tag is the draft marker; never push it
    // again from the "has open draft" branch below.
    tags.push(`草稿 v${item.draftVersion}`);
  }
  if (
    item.status !== "review" &&
    item.publishedVersion > 0 &&
    item.draftRevisionStatus === "draft" &&
    item.draftVersion > item.publishedVersion
  ) {
    tags.push(`草稿 v${item.draftVersion}`);
  }
  if (item.unmounted) tags.push("未挂载");
  if (item.backendStatus === "blocked") tags.push("已阻塞");
  if (item.backendStatus === "deprecated") tags.push("已弃用");
  return [...new Set(tags)];
}

function matchesFilter(item: FunctionDef, filter: FnFilter): boolean {
  if (filter === "all") return true;
  if (filter === "published") return item.status === "published";
  if (filter === "review") return item.status === "review";
  return item.status === "draft";
}

function scoreMicro(item: FunctionDef): string {
  if (item.scorecard.length === 0) return "暂无版本指标对账数据";
  const improved = item.scorecard.filter((row) => row.trend === "up").length;
  const regressed = item.scorecard.filter((row) => row.trend === "down").length;
  return `较线上：${improved} 项变好 · ${regressed} 项退化`;
}

function categoryOf(item: MemoryItemView): string {
  return item.categoryLabel || "未分类";
}

export function PartnerDetail(props: PartnerDetailProps): ReactElement {
  usePartnersStyles();
  const { partner, functions } = props;
  const catalog = props.allFunctions ?? functions;
  /**
   * Mounted functions for THIS partner. With real bot data (mountsByPartner) the
   * map is authoritative: an empty array means nothing is mounted, and an absent
   * key also means nothing is mounted. Only direct callers without mount data
   * fall back to the legacy partnerId bucket.
   */
  const partnerFunctions = useMemo(() => {
    if (props.mountsByPartner !== undefined) {
      const ids = props.mountsByPartner[partner.id] ?? [];
      return catalog.filter((item) => ids.includes(item.id));
    }
    return functions.filter((item) => item.partnerId === partner.id);
  }, [catalog, functions, partner.id, props.mountsByPartner]);
  const mountedIdSet = useMemo(() => new Set(partnerFunctions.map((item) => item.id)), [partnerFunctions]);
  const mountCandidates = useMemo(
    () => catalog.filter((item) => !mountedIdSet.has(item.id)),
    [catalog, mountedIdSet],
  );
  const [lens, setLens] = useState<DetailLens>(props.initialLens ?? "functions");
  const [filter, setFilter] = useState<FnFilter>("all");
  const [mountOpen, setMountOpen] = useState(false);
  const [mountQuery, setMountQuery] = useState("");
  const [mountTarget, setMountTarget] = useState<{ readonly kind: "mount" | "unmount"; readonly item: FunctionDef } | null>(null);
  const [mountBusy, setMountBusy] = useState(false);
  const [mountError, setMountError] = useState<string | null>(null);
  const [mountNotice, setMountNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [localImportRaw, setLocalImportRaw] = useState("");
  const importRaw = props.importRaw ?? localImportRaw;
  const setImportRaw = (value: string): void => {
    if (props.onImportRawChange) props.onImportRawChange(value);
    else setLocalImportRaw(value);
  };
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [importBusy, setImportBusy] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSummary, setNewSummary] = useState("");
  const [newFirstStep, setNewFirstStep] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Memory lens state
  const [memory, setMemory] = useState<PartnerMemoryView | null>(null);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryCategory, setMemoryCategory] = useState("__all__");
  const [ltEntries, setLtEntries] = useState<MemoryItemView[]>([]);
  const [ltMemoryId, setLtMemoryId] = useState<string | null>(null);
  const [ltTitle, setLtTitle] = useState("长期设定");
  const [ltBody, setLtBody] = useState("");
  const [ltUpdatedAt, setLtUpdatedAt] = useState<string>("");
  const [ltBaselineTitle, setLtBaselineTitle] = useState("长期设定");
  const [ltBaselineBody, setLtBaselineBody] = useState("");
  const ltMemoryIdRef = useRef<string | null>(null);
  ltMemoryIdRef.current = ltMemoryId;
  const [ltLoading, setLtLoading] = useState(false);
  const [ltSaving, setLtSaving] = useState(false);
  const [ltNotice, setLtNotice] = useState<string | null>(null);
  const [ltError, setLtError] = useState<string | null>(null);
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null);
  const [memoryActionError, setMemoryActionError] = useState<string | null>(null);

  // Permission lens state
  const [policies, setPolicies] = useState<PermissionRowWithMeta[]>([]);
  const [policiesLoading, setPoliciesLoading] = useState(false);
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [permNotice, setPermNotice] = useState<string | null>(null);

  // Receipts side panel
  const [receiptsOpen, setReceiptsOpen] = useState(false);
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [receiptsLoading, setReceiptsLoading] = useState(false);
  const [receiptsError, setReceiptsError] = useState<string | null>(null);
  const receiptsLoadedRef = useRef(false);

  const counts: Record<FnFilter, number> = {
    all: partnerFunctions.length,
    published: partnerFunctions.filter((item) => matchesFilter(item, "published")).length,
    review: partnerFunctions.filter((item) => matchesFilter(item, "review")).length,
    draft: partnerFunctions.filter((item) => matchesFilter(item, "draft")).length,
  };
  const filtered = partnerFunctions.filter((item) => matchesFilter(item, filter));
  const shownCandidates = mountCandidates.filter((item) => {
    const q = mountQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q)
      || (item.summary ?? "").toLowerCase().includes(q)
      || (item.slug ?? "").toLowerCase().includes(q)
      || item.id.toLowerCase().includes(q)
    );
  });

  const confirmMount = async (): Promise<void> => {
    if (!mountTarget || mountBusy) return;
    const { kind, item } = mountTarget;
    setMountBusy(true);
    setMountError(null);
    setMountNotice(null);
    try {
      if (kind === "mount") {
        if (!props.onMountFunction) throw new Error("未连接真实挂载接口，无法挂载职能");
        await props.onMountFunction(partner, item.id);
        if (!mountedRef.current) return;
        setMountNotice(`已为「${partner.name}」挂载「${item.name}」`);
      } else {
        if (!props.onUnmountFunction) throw new Error("未连接真实卸载接口，无法卸载职能");
        await props.onUnmountFunction(partner, item.id);
        if (!mountedRef.current) return;
        setMountNotice(`已从「${partner.name}」卸载「${item.name}」`);
      }
      setMountTarget(null);
      setMountQuery("");
    } catch (error) {
      if (!mountedRef.current) return;
      const code = apiErrorCode(error);
      setMountError(code === "FUNCTION_NOT_PUBLISHED" ? `${code}：${apiErrorMessage(error)}` : apiErrorMessage(error));
    } finally {
      if (mountedRef.current) setMountBusy(false);
    }
  };

  const loadReceipts = useCallback(async (): Promise<void> => {
    if (!props.loadReceipts) {
      setReceipts([]);
      receiptsLoadedRef.current = true;
      return;
    }
    setReceiptsLoading(true);
    setReceiptsError(null);
    try {
      const rows = await props.loadReceipts(partner.botId);
      if (!mountedRef.current) return;
      setReceipts(rows);
      receiptsLoadedRef.current = true;
    } catch (error) {
      if (!mountedRef.current) return;
      setReceiptsError(apiErrorMessage(error));
    } finally {
      if (mountedRef.current) setReceiptsLoading(false);
    }
  }, [partner.botId, props.loadReceipts]);

  const openReceipts = useCallback((): void => {
    setReceiptsOpen(true);
    if (!receiptsLoadedRef.current) void loadReceipts();
  }, [loadReceipts]);

  useEffect(() => {
    if (props.autoOpenReceipts) openReceipts();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per partner mount
  }, [partner.botId]);

  const readLongTermEntry = useCallback(
    async (memoryId: string): Promise<void> => {
      if (!props.readLongTerm) return;
      setLtLoading(true);
      setLtError(null);
      try {
        const detail = await props.readLongTerm(partner.botId, memoryId);
        if (!mountedRef.current) return;
        setLtMemoryId(memoryId);
        setLtTitle(detail.title);
        setLtBody(detail.body);
        setLtUpdatedAt(detail.updatedAt);
        setLtBaselineTitle(detail.title);
        setLtBaselineBody(detail.body);
      } catch (error) {
        if (!mountedRef.current) return;
        setLtError(apiErrorMessage(error));
      } finally {
        if (mountedRef.current) setLtLoading(false);
      }
    },
    [partner.botId, props.readLongTerm],
  );

  const refreshMemory = useCallback(
    async (preferId?: string | null, opts?: { readonly preserveEditor?: boolean }): Promise<void> => {
      if (!props.loadMemory) {
        setMemory({ botId: partner.botId, longTerm: [], groups: [], totalCount: 0 });
        return;
      }
      setMemoryLoading(true);
      setMemoryError(null);
      try {
        const view = await props.loadMemory(partner.botId);
        if (!mountedRef.current) return;
        setMemory(view);
        const entries = view.longTerm ?? [];
        setLtEntries([...entries]);
        // Visibility toggles refresh the right-hand list only; never overwrite
        // unsaved editor text or the currently selected/new long-term entry.
        if (opts?.preserveEditor) return;
        const currentId = ltMemoryIdRef.current;
        const chosen =
          (preferId ? entries.find((item) => item.entryId === preferId) : undefined) ??
          (currentId ? entries.find((item) => item.entryId === currentId) : undefined) ??
          entries[0] ??
          null;
        if (chosen) {
          await readLongTermEntry(chosen.entryId);
        } else {
          setLtMemoryId(null);
          setLtTitle("长期设定");
          setLtBody("");
          setLtUpdatedAt("");
          setLtBaselineTitle("长期设定");
          setLtBaselineBody("");
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setMemoryError(apiErrorMessage(error));
      } finally {
        if (mountedRef.current) setMemoryLoading(false);
      }
    },
    [partner.botId, props.loadMemory, readLongTermEntry],
  );

  useEffect(() => {
    if (lens === "memory" && memory === null && !memoryLoading) void refreshMemory();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once when lens opens
  }, [lens]);

  useEffect(() => {
    if (lens !== "perm" || !props.loadPolicies) return undefined;
    let cancelled = false;
    setPoliciesLoading(true);
    setPoliciesError(null);
    props
      .loadPolicies(partner.botId)
      .then((rows) => {
        if (!cancelled) setPolicies(rows);
      })
      .catch((error) => {
        if (!cancelled) setPoliciesError(apiErrorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setPoliciesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [lens, partner.botId, props.loadPolicies]);

  const handleCreate = async (): Promise<void> => {
    if (createBusy) return;
    const name = newName.trim();
    const summary = newSummary.trim();
    if (!name) {
      setCreateError("请填写职能名称。");
      return;
    }
    if (!summary) {
      setCreateError("请填写一句职能说明。");
      return;
    }
    setCreateBusy(true);
    setCreateError(null);
    try {
      await props.onCreateFunction(partner, {
        name,
        summary,
        firstStep: newFirstStep.trim(),
      });
    } catch (error) {
      setCreateError(apiErrorMessage(error));
    } finally {
      setCreateBusy(false);
    }
  };

  const handleImportFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files && event.target.files[0] ? event.target.files[0] : null;
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setImportRaw(typeof reader.result === "string" ? reader.result : "");
      setImportNotice(`已读取文件「${file.name}」，点「确认导入」提交到后端校验。`);
      setImportError(null);
    };
    reader.onerror = () => setImportError("读取所选文件失败，请重试或直接粘贴 JSON。");
    reader.readAsText(file);
  };

  const submitImport = async (): Promise<void> => {
    if (importBusy) return;
    const raw = importRaw.trim();
    if (!raw) {
      setImportError("请粘贴职能 JSON 或 Markdown 内容后再导入。");
      return;
    }
    setImportBusy(true);
    setImportError(null);
    setImportNotice(null);
    try {
      const imported = await props.onImportFunction(partner, raw);
      if (imported) {
        setImportNotice(
          `已导入「${imported.name}」（${FUNCTION_STATUS_LABEL[imported.status]} v${imported.draftVersion}，尚未发布生效）`,
        );
      } else {
        setImportNotice("导入请求已被后端接受；职能列表已刷新。");
      }
      setImportRaw("");
    } catch (error) {
      setImportError(apiErrorMessage(error));
    } finally {
      setImportBusy(false);
    }
  };

  const saveLongTerm = async (): Promise<{ readonly ok: boolean; readonly error?: string }> => {
    if (ltSaving) return { ok: false, error: "正在保存，请稍候。" };
    if (!props.saveLongTerm) {
      const message = "未连接长期记忆保存接口。";
      setLtError(message);
      return { ok: false, error: message };
    }
    if (!ltTitle.trim() || !ltBody.trim()) {
      const message = "长期设定的标题和内容都不能为空。";
      setLtError(message);
      return { ok: false, error: message };
    }
    setLtSaving(true);
    setLtError(null);
    setLtNotice(null);
    try {
      const result = await props.saveLongTerm(partner.botId, {
        memoryId: ltMemoryId,
        title: ltTitle.trim(),
        body: ltBody,
        updatedAt: ltUpdatedAt || undefined,
      });
      const savedId = result && typeof result === "object" && "entryId" in result ? result.entryId ?? null : null;
      await refreshMemory(savedId);
      setLtNotice(ltMemoryId ? "已保存为长期记忆的新版本（旧版本可追溯）" : "已新建长期记忆条目");
      return { ok: true };
    } catch (error) {
      const message = apiErrorMessage(error);
      setLtError(message);
      return { ok: false, error: message };
    } finally {
      setLtSaving(false);
    }
  };

  const toggleMemory = async (entry: MemoryItemView): Promise<void> => {
    if (memoryBusyId || !props.setMemoryVisibility) return;
    setMemoryBusyId(entry.entryId);
    setMemoryActionError(null);
    try {
      await props.setMemoryVisibility(entry.entryId, !entry.aiVisible);
      await refreshMemory(undefined, { preserveEditor: true });
    } catch (error) {
      setMemoryActionError(apiErrorMessage(error));
    } finally {
      setMemoryBusyId(null);
    }
  };

  const memoryItems: readonly MemoryItemView[] = useMemo(() => {
    if (!memory) return [];
    const list: MemoryItemView[] = [...memory.longTerm];
    for (const group of memory.groups) {
      for (const item of group.shared) list.push(item);
      for (const item of group.personal) list.push(item);
    }
    const seen = new Set<string>();
    return list.filter((item) => {
      if (seen.has(item.entryId)) return false;
      seen.add(item.entryId);
      return true;
    });
  }, [memory]);

  const categories = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of memoryItems) map.set(categoryOf(item), categoryOf(item));
    return [...map.entries()].map(([id, label]) => ({ id, label }));
  }, [memoryItems]);

  const shownMemoryItems = memoryCategory === "__all__" ? memoryItems : memoryItems.filter((item) => categoryOf(item) === memoryCategory);
  const ltDirty = ltTitle !== ltBaselineTitle || ltBody !== ltBaselineBody;
  const guardApiRef = useRef<{
    save: () => Promise<{ readonly ok: boolean; readonly error?: string }>;
    discard: () => void;
  }>({
    save: () => Promise.resolve({ ok: true }),
    discard: () => undefined,
  });
  guardApiRef.current = {
    save: () => saveLongTerm(),
    discard: () => {
      setLtTitle(ltBaselineTitle);
      setLtBody(ltBaselineBody);
      setLtNotice(null);
      setLtError(null);
    },
  };
  useEffect(() => {
    const notify = props.onGuardStateChange;
    if (!notify) return undefined;
    notify(
      ltDirty
        ? {
            label: "长期设定",
            dirty: true,
            save: () => guardApiRef.current.save(),
            discard: () => guardApiRef.current.discard(),
          }
        : null,
    );
    return () => notify(null);
  }, [ltDirty, props.onGuardStateChange]);
  const activeStatus = useMemo(() => {
    const rep = partnerFunctions.find((item) => item.status === "published") ?? partnerFunctions[0];
    return rep ? FUNCTION_STATUS_LABEL[rep.status] : "";
  }, [partnerFunctions]);

  return (
    <div className={`sfp-detail-scroll${props.inDialog ? " is-dialog" : ""}`} data-testid="lens-detail-view">
      <div className="sfp-detail-inner">
        <section className={`sfp-id-banner sfp-part-${partner.id}`} aria-label={`${partner.name}身份横幅`}>
          <div className="sfp-banner-art-wrap">
            <CraftArt partner={partner} variant="banner" showCraft={false} showSeal={false} className="sfp-banner-art" />
          </div>
          <div className="sfp-banner-avatar-wrap">
            <PartnerAvatar partner={partner} size={84} className="sfp-banner-avatar" testId={`partner-detail-avatar-${partner.id}`} />
            <SfButton
              size="sm"
              variant="secondary"
              data-testid="change-avatar-btn"
              onClick={() => setAvatarOpen(true)}
            >
              更换头像
            </SfButton>
          </div>
          <div className="sfp-banner-text">
            <h2 className="sfp-banner-name">{partner.name}</h2>
            <p className="sfp-banner-intro">{partner.intro}</p>
            <div className="sfp-banner-scenes">
              <span className="sfp-banner-scenes-label">已挂载职能</span>
              {partnerFunctions.length > 0 ? (
                partnerFunctions.map((item) => (
                  <span key={item.id} className="sfp-scene-pill" data-testid={`banner-function-${item.id}`}>
                    {item.name} · {FUNCTION_STATUS_LABEL[item.status]}
                  </span>
                ))
              ) : (
                <span className="sfp-muted-hint">还没有挂载职能（{activeStatus || "草稿可新建"}）</span>
              )}
            </div>
            {props.positions && props.positions.length > 0 ? (
              <div className="sfp-banner-scenes" data-testid="partner-positions">
                <span className="sfp-banner-scenes-label">现场岗位</span>
                {props.positions.map((position) => (
                  <span key={`${position.projectKey}-${position.projectName}`} className="sfp-scene-pill">
                    在〈{position.projectName}〉担任{position.roleLabel}
                  </span>
                ))}
                {props.onOpenProjectField && props.positions[0] ? (
                  <SfButton
                    size="sm"
                    variant="ghost"
                    data-testid="go-field-roster-btn"
                    onClick={() => props.onOpenProjectField?.(props.positions![0]!.projectKey, "settings")}
                  >
                    去现场花名册看岗位
                  </SfButton>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="sfp-banner-role">
            {props.onOpenBackdrop ? (
              <SfButton
                size="sm"
                variant="ghost"
                data-testid={`partner-detail-bg-open-${partner.botId}`}
                onClick={() => props.onOpenBackdrop?.(partner)}
              >
                换背景
              </SfButton>
            ) : null}
            <SfButton
              size="sm"
              variant="secondary"
              data-testid="edit-partner-btn"
              onClick={() => props.onEditPartner(partner)}
            >
              编辑资料
            </SfButton>
            <span className="sfp-muted-hint">名称、简介与角色契约三项</span>
          </div>
        </section>

        <div className="sfp-detail-tabs-row">
          <div className="sfp-detail-tabs" role="tablist" aria-label="伙伴能力镜头">
            {DETAIL_LENS_ITEMS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={lens === item.id}
                data-active={lens === item.id ? "true" : "false"}
                className="sfp-detail-tab"
                data-testid={`detail-tab-${item.id}`}
                onClick={() => setLens(item.id)}
              >
                {item.label}
                {item.id === "functions" ? <span className="sfp-tab-count">{partnerFunctions.length}</span> : null}
              </button>
            ))}
          </div>
          {props.inDialog ? null : (
            <SfButton
              size="sm"
              variant="ghost"
              data-testid="detail-back"
              onClick={props.onBack}
            >
              ← 返回全部伙伴
            </SfButton>
          )}
        </div>

        {lens === "functions" ? (
          <section className="sfp-detail-body sfp-fn-lens" data-testid="detail-lens-functions">
            <div className="sfp-fn-toolbar">
              <div className="sfp-filter-chips" role="group" aria-label="按状态筛选职能">
                {FILTERS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className="sfp-filter-chip"
                    data-active={filter === item.id ? "true" : "false"}
                    aria-pressed={filter === item.id}
                    data-testid={`fn-filter-${item.id}`}
                    onClick={() => setFilter(item.id)}
                  >
                    {item.label}
                    <span className="sfp-chip-count">{counts[item.id]}</span>
                  </button>
                ))}
              </div>
              <div className="sfp-fn-toolbar-actions">
                <SfButton
                  size="sm"
                  variant="secondary"
                  data-testid="mount-open-btn"
                  aria-expanded={mountOpen}
                  onClick={() => {
                    setMountOpen((prev) => !prev);
                    setMountError(null);
                  }}
                >
                  {mountOpen ? "收起挂载" : "挂载职能"}
                </SfButton>
                <SfButton
                  size="sm"
                  variant="secondary"
                  icon={<SfPlusIcon size={15} strokeWidth={1.7} />}
                  data-testid="new-function-btn"
                  onClick={() => {
                    setNewName("");
                    setNewSummary("");
                    setNewFirstStep("");
                    setCreateError(null);
                    setCreateOpen(true);
                  }}
                >
                  新建职能
                </SfButton>
                <SfButton
                  size="sm"
                  variant="ghost"
                  data-testid="import-function-btn"
                  onClick={() => {
                    setImportOpen((prev) => !prev);
                    setImportError(null);
                  }}
                >
                  导入职能
                </SfButton>
              </div>
            </div>
            {mountNotice ? (
              <div className="sfp-inline-notice" role="status" data-testid="mount-notice">
                {mountNotice}
              </div>
            ) : null}
            {mountOpen ? (
              <div className="sfp-mount-panel" data-testid="mount-picker" role="region" aria-label="可挂载职能">
                <div className="sfp-mount-panel-head">
                  <SfInput
                    className="sfp-mount-search"
                    data-testid="mount-search-input"
                    aria-label="搜索可挂载职能"
                    placeholder="搜索名称、说明或标识"
                    value={mountQuery}
                    onChange={(event) => setMountQuery(event.target.value)}
                  />
                  <span className="sfp-muted-hint">
                    未挂载到本伙伴 {mountCandidates.length} 条
                  </span>
                </div>
                {shownCandidates.length === 0 ? (
                  <div className="sfp-empty sfp-empty-compact" data-testid="mount-empty">
                    {mountCandidates.length === 0 ? "全部职能都已挂载到这位伙伴。" : "没有符合条件的可挂载职能。"}
                  </div>
                ) : (
                  <div className="sfp-mount-list">
                    {shownCandidates.map((item) => {
                      const backend = item.backendStatus ?? item.status;
                      const mountable = backend === "published";
                      return (
                        <article
                          key={item.id}
                          className="sfp-mount-row"
                          data-testid={`mount-candidate-${item.id}`}
                          data-mountable={mountable ? "true" : "false"}
                        >
                          <div className="sfp-mount-row-text">
                            <div className="sfp-mount-row-title">
                              <strong>{item.name}</strong>
                              <span className="sfp-status-tag" data-status={item.status}>
                                {BACKEND_FUNCTION_STATUS_LABEL[backend] ?? backend}
                              </span>
                              <span className="sfp-muted-hint">未挂载</span>
                            </div>
                            {item.summary ? <p className="sfp-mount-row-summary">{item.summary}</p> : null}
                            {!mountable ? (
                              <span className="sfp-mount-hint" data-testid={`mount-hint-${item.id}`}>
                                正式发布后才能挂载
                              </span>
                            ) : null}
                          </div>
                          <SfButton
                            size="sm"
                            variant="secondary"
                            data-testid={`mount-btn-${item.id}`}
                            data-sf-cap="fn.mount"
                            disabled={!mountable || mountBusy}
                            onClick={() => {
                              setMountError(null);
                              setMountNotice(null);
                              setMountTarget({ kind: "mount", item });
                            }}
                          >
                            挂载
                          </SfButton>
                        </article>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : null}
            {importOpen ? (
              <div className="sfp-import-panel" data-testid="import-panel">
                <label className="sfp-file-label">
                  <input
                    type="file"
                    accept=".json,.md,.markdown,application/json,text/markdown"
                    className="sfp-file-input"
                    data-testid="import-file-input"
                    onChange={handleImportFile}
                  />
                  <span>选择文件（可选）</span>
                </label>
                <SfTextarea
                  className="sfp-import-raw"
                  data-testid="import-raw-input"
                  aria-label="职能导入内容"
                  value={importRaw}
                  rows={4}
                  maxAutoHeight={140}
                  disabled={importBusy}
                  placeholder="粘贴职能导出 JSON（sffunction@1）或 SKILL.md / Markdown 正文"
                  onChange={(event) => setImportRaw(event.target.value)}
                />
                <div className="sfp-draft-actions-row">
                  <SfButton
                    size="sm"
                    variant="primary"
                    disabled={importBusy}
                    data-testid="import-submit-btn"
                    onClick={() => {
                      void submitImport();
                    }}
                  >
                    {importBusy ? "正在导入…" : "确认导入"}
                  </SfButton>
                  <SfButton
                    size="sm"
                    variant="ghost"
                    disabled={importBusy}
                    onClick={() => {
                      setImportOpen(false);
                      setImportNotice(null);
                      setImportError(null);
                    }}
                  >
                    收起
                  </SfButton>
                </div>
                {importNotice ? (
                  <div className="sfp-inline-notice" role="status" data-testid="import-notice">
                    {importNotice}
                  </div>
                ) : null}
                {importError ? (
                  <div className="sfp-inline-error" role="alert" data-testid="import-error">
                    {importError}
                  </div>
                ) : null}
              </div>
            ) : null}
            {filtered.length > 0 ? (
              <div className="sfp-fn-grid">
                {filtered.map((item) => {
                  const tags = cardTags(item);
                  const hasCaseCount = item.examples.golden + item.examples.negative > 0;
                  return (
                    <article
                      key={item.id}
                      className={`sfp-fn-card sfp-part-${partner.id}`}
                      data-testid={`fn-card-${item.id}`}
                    >
                      <div className="sfp-fn-band" aria-hidden="true" />
                      <div className="sfp-fn-body">
                        <div className="sfp-fn-head">
                          <span className="sfp-fn-seal" aria-hidden="true">
                            <CraftSeal kind={partner.seal} size={34} />
                          </span>
                          <div className="sfp-fn-title-wrap">
                            <h3 className="sfp-fn-name">{item.name}</h3>
                            <div className="sfp-fn-tags">
                              {tags.map((tag, tagIndex) => (
                                <span key={`${tag}-${tagIndex}`} className="sfp-status-tag" data-status={item.status}>
                                  {tag}
                                </span>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="sfp-fn-meta">
                          <span>{hasCaseCount ? `正例 ${item.examples.golden} · 反例 ${item.examples.negative}` : "暂无已保存测试题"}</span>
                          <span className="sfp-meta-sep" aria-hidden="true">
                            ·
                          </span>
                          <span>{item.publishedVersion > 0 ? `线上 v${item.publishedVersion}` : "尚未发布"}</span>
                        </div>
                        <div className="sfp-fn-score" data-regressed={item.scorecard.some((row) => row.trend === "down") ? "true" : "false"}>
                          <span>{scoreMicro(item)}</span>
                        </div>
                        <p className="sfp-fn-criteria">
                          <span className="sfp-fn-criteria-label">总体标准</span>
                          {item.criteria || "尚未填写总体发布验收标准"}
                        </p>
                      </div>
                      <div className="sfp-fn-actions">
                        <SfButton
                          size="sm"
                          variant="secondary"
                          data-testid={`fn-open-rev-${item.id}`}
                          onClick={() => props.onOpenRevision(partner.id, item.id)}
                        >
                          打开修订
                        </SfButton>
                        <SfButton
                          size="sm"
                          variant="ghost"
                          data-testid={`fn-receipt-${item.id}`}
                          onClick={() => openReceipts()}
                        >
                          查看注入回执
                        </SfButton>
                        <SfButton
                          size="sm"
                          variant="ghost"
                          data-testid={`fn-unmount-${item.id}`}
                          disabled={mountBusy}
                          onClick={() => {
                            setMountError(null);
                            setMountNotice(null);
                            setMountTarget({ kind: "unmount", item });
                          }}
                        >
                          卸载
                        </SfButton>
                      </div>
                    </article>
                  );
                })}
              </div>
            ) : (
              <div className="sfp-empty" data-testid="fn-empty">
                {partnerFunctions.length === 0
                  ? "这位伙伴还没有挂载职能。点「新建职能」起草一条，发布后可挂载到伙伴。"
                  : "这个筛选下还没有职能。切回「全部」看看其他状态，或新建一条。"}
              </div>
            )}
          </section>
        ) : null}

        {lens === "memory" ? (
          <section className="sfp-detail-body sfp-memory-lens" data-testid="detail-lens-memory">
            {memoryLoading && memory === null ? (
              <SfLoading label="正在读取伙伴记忆…" delayMs={120} />
            ) : memoryError && memory === null ? (
              <div className="sfp-inline-error" role="alert" data-testid="memory-load-error">
                <span>读取记忆失败：{memoryError}</span>
                <SfButton size="sm" variant="secondary" onClick={() => void refreshMemory()}>
                  重试
                </SfButton>
              </div>
            ) : (
              <div className="sfp-memory-grid">
                <div className="sfp-paper-card">
                  <div className="sfp-card-heading">
                    <h3 className="sfp-section-title">长期设定</h3>
                    <span className="sfp-section-note">
                      {ltMemoryId ? "来自伙伴长期记忆 · 保存会生成新版本" : "尚未创建长期记忆 · 保存后新建"}
                    </span>
                  </div>
                  {ltEntries.length > 1 ? (
                    <div className="sfp-filter-chips" role="group" aria-label="长期记忆条目">
                      {ltEntries.map((entry, index) => (
                        <button
                          key={entry.entryId}
                          type="button"
                          className="sfp-mat-chip"
                          data-active={ltMemoryId === entry.entryId ? "true" : "false"}
                          data-testid={`long-term-entry-${index}`}
                          onClick={() => void readLongTermEntry(entry.entryId)}
                        >
                          {entry.title || `条目 ${index + 1}`}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="sfp-mat-chip"
                        data-active={ltMemoryId === null ? "true" : "false"}
                        data-testid="long-term-entry-new"
                        onClick={() => {
                          setLtMemoryId(null);
                          setLtTitle("长期设定");
                          setLtBody("");
                          setLtUpdatedAt("");
                          setLtBaselineTitle("长期设定");
                          setLtBaselineBody("");
                          setLtNotice(null);
                          setLtError(null);
                        }}
                      >
                        新建一条
                      </button>
                    </div>
                  ) : null}
                  {ltLoading ? (
                    <p className="sfp-muted-hint">正在读取长期设定全文…</p>
                  ) : (
                    <>
                      <label className="sfp-field-label" htmlFor="sfp-long-term-title-input">
                        标题
                      </label>
                      <SfInput
                        id="sfp-long-term-title-input"
                        data-testid="long-term-title-input"
                        aria-label="长期设定标题"
                        value={ltTitle}
                        disabled={ltSaving}
                        onChange={(event) => {
                          setLtTitle(event.target.value);
                          setLtNotice(null);
                        }}
                      />
                      <label className="sfp-field-label" htmlFor="sfp-long-term-body-input">
                        长期工作原则
                      </label>
                      <SfTextarea
                        id="sfp-long-term-body-input"
                        className="sfp-principles-input"
                        aria-label="长期设定"
                        data-testid="principles-input"
                        value={ltBody}
                        rows={5}
                        maxAutoHeight={188}
                        disabled={ltSaving}
                        placeholder="写下这位伙伴长期遵守的工作原则；保存后会写入长期记忆（每次保存生成新版本）"
                        onChange={(event) => {
                          setLtBody(event.target.value);
                          setLtNotice(null);
                        }}
                      />
                    </>
                  )}
                  <div className="sfp-principles-actions">
                    <SfButton
                      size="sm"
                      variant="secondary"
                      disabled={!ltDirty || ltSaving || ltLoading}
                      data-testid="save-principles-btn"
                      onClick={() => {
                        void saveLongTerm();
                      }}
                    >
                      {ltSaving ? "正在保存…" : "保存设定"}
                    </SfButton>
                    {ltNotice ? (
                      <span className="sfp-inline-notice" role="status" data-testid="principles-notice">
                        {ltNotice}
                      </span>
                    ) : ltError ? (
                      <span className="sfp-inline-error" role="alert" data-testid="principles-error">
                        {ltError}
                      </span>
                    ) : ltDirty ? (
                      <span className="sfp-muted-hint">有未保存的设定修改 · 保存成功后写入长期记忆</span>
                    ) : (
                      <span className="sfp-muted-hint">修改后点「保存设定」，保存到真实长期记忆</span>
                    )}
                  </div>
                  <div className="sfp-bucket-row">
                    <span className="sfp-bucket-label">记忆分类</span>
                    <div className="sfp-filter-chips" role="group" aria-label="记忆分类">
                      <button
                        type="button"
                        className="sfp-mat-chip"
                        data-active={memoryCategory === "__all__" ? "true" : "false"}
                        data-testid="memory-bucket-all"
                        onClick={() => setMemoryCategory("__all__")}
                      >
                        全部
                      </button>
                      {categories.map((cat) => (
                        <button
                          key={cat.id}
                          type="button"
                          className="sfp-mat-chip"
                          data-active={memoryCategory === cat.id ? "true" : "false"}
                          data-testid={`memory-bucket-${cat.id}`}
                          onClick={() => setMemoryCategory(cat.id)}
                        >
                          {cat.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="sfp-memory-right">
                  <div className="sfp-card-heading">
                    <h3 className="sfp-section-title">记忆条目</h3>
                    <span className="sfp-section-note" data-testid="memory-bucket-current">
                      {memoryCategory === "__all__" ? "全部" : memoryCategory} · {shownMemoryItems.length} 条
                    </span>
                  </div>
                  {memoryActionError ? (
                    <p className="sfp-inline-error" role="alert" data-testid="memory-action-error">
                      {memoryActionError}
                    </p>
                  ) : null}
                  <div className="sfp-memory-list">
                    {shownMemoryItems.map((item) => {
                      const isHidden = item.aiVisible === false;
                      return (
                        <article
                          key={item.entryId}
                          className={`sfp-memory-card${isHidden ? " is-disabled" : ""}`}
                          data-testid={`memory-item-${item.entryId}`}
                        >
                          <p className="sfp-memory-text">
                            <strong>{item.title}</strong>
                            {item.excerpt ? ` · ${item.excerpt}` : ""}
                          </p>
                          <div className="sfp-memory-foot">
                            <span className="sfp-visible-tag" data-disabled={isHidden ? "true" : "false"}>
                              <span className="sfp-visible-dot" aria-hidden="true" />
                              {isHidden ? "对 AI 隐藏" : "AI 可见"}
                            </span>
                            <SfSwitch
                              id={`mem-switch-${item.entryId}`}
                              className="sfp-memory-switch"
                              label="对 AI 隐藏"
                              checked={isHidden}
                              disabled={memoryBusyId === item.entryId}
                              onChange={() => {
                                void toggleMemory(item);
                              }}
                            />
                          </div>
                        </article>
                      );
                    })}
                    {shownMemoryItems.length === 0 ? (
                      <div className="sfp-empty sfp-empty-compact" data-testid="memory-empty">
                        这位伙伴还没有记忆条目；在左侧保存长期设定或使用记忆页沉淀后会出现在这里。
                      </div>
                    ) : null}
                  </div>
                  <SfButton
                    size="sm"
                    variant="ghost"
                    data-testid="memory-receipts-btn"
                    onClick={() => openReceipts()}
                  >
                    查看职能注入记录
                  </SfButton>
                </div>
              </div>
            )}
          </section>
        ) : null}

        {lens === "perm" ? (
          <section className="sfp-detail-body sfp-perm-lens" data-testid="detail-lens-perm">
            <div className="sfp-paper-card sfp-perm-card">
              <div className="sfp-card-heading">
                <h3 className="sfp-section-title">这位伙伴的权限范围</h3>
                <span className="sfp-section-note">只读摘要 · 完整策略表在设置中统一维护</span>
              </div>
              <p className="sfp-muted-hint">
                伙伴详情只展示与这位伙伴直接相关的策略条目，不在本页内嵌可写的完整策略表，避免与全局设置重复维护。
              </p>
              {policiesLoading ? (
                <p className="sfp-muted-hint">正在读取权限策略…</p>
              ) : policiesError ? (
                <div className="sfp-inline-error" role="alert" data-testid="policies-error">
                  <span>读取权限策略失败：{policiesError}</span>
                </div>
              ) : policies.length === 0 ? (
                <div className="sfp-empty sfp-empty-compact" data-testid="perm-empty">
                  这位伙伴还没有单独的权限策略记录；默认拒绝，需要授权时在设置里配置。
                </div>
              ) : (
                <div className="sfp-perm-list">
                  {policies.map((row) => {
                    const inactive = row.revoked === true || row.expired === true;
                    const stateText = row.revoked ? "已吊销" : row.expired ? "已过期" : PERMISSION_STATE_LABEL[row.effect];
                    return (
                      <div
                        key={row.policyId ?? row.capability}
                        className="sfp-perm-row"
                        data-state={inactive ? "inactive" : row.effect}
                      >
                        <span className="sfp-perm-cap">{row.capability}</span>
                        <span className="sfp-scope-tag">{scopeLabel(row.scopeKind)}</span>
                        <span className="sfp-perm-status" data-state={inactive ? "inactive" : row.effect}>
                          <span className="sfp-status-dot" aria-hidden="true" />
                          {stateText}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="sfp-perm-foot">
                <span className="sfp-perm-foot-text">
                  完整的权限策略表在「设置 → 权限与审计」里统一修改
                </span>
                <SfButton
                  size="sm"
                  variant="secondary"
                  data-testid="perm-go-settings"
                  onClick={() => {
                    if (props.onRequestSettings) {
                      props.onRequestSettings("security");
                      setPermNotice("已跳转到「设置 → 权限与审计」");
                    } else {
                      setPermNotice("请前往「设置 → 权限与审计」修改权限");
                    }
                  }}
                >
                  去设置修改权限
                </SfButton>
              </div>
              {permNotice ? (
                <div className="sfp-inline-notice" role="status" data-testid="perm-notice">
                  {permNotice}
                </div>
              ) : null}
            </div>
          </section>
        ) : null}

      </div>

      {avatarOpen ? <PartnerAvatarEditor partner={partner} onClose={() => setAvatarOpen(false)} /> : null}

      {createOpen ? (
        <SfDialog
          open
          title={`新建职能 · ${partner.name}`}
          subtitle="先创建职能草稿与首个修订，再进入修订台补充步骤与发布标准；不会自动发布或挂载"
          width={620}
          data-testid="new-function-dialog"
          onClose={() => {
            if (!createBusy) setCreateOpen(false);
          }}
          footer={
            <>
              <SfButton
                size="sm"
                variant="secondary"
                disabled={createBusy}
                data-testid="new-function-cancel-btn"
                onClick={() => setCreateOpen(false)}
              >
                取消
              </SfButton>
              <SfButton
                size="sm"
                variant="primary"
                disabled={createBusy}
                data-testid="new-function-submit-btn"
                onClick={() => {
                  void handleCreate();
                }}
              >
                {createBusy ? "正在创建…" : "创建职能草稿"}
              </SfButton>
            </>
          }
        >
          <div className="sfp-editor-form">
            <label className="sfp-field-label" htmlFor="sfp-new-fn-name">
              职能名称
            </label>
            <SfInput
              id="sfp-new-fn-name"
              data-testid="new-function-name-input"
              aria-label="职能名称"
              value={newName}
              disabled={createBusy}
              onChange={(event) => setNewName(event.target.value)}
            />
            <label className="sfp-field-label" htmlFor="sfp-new-fn-summary">
              一句职能说明
            </label>
            <SfInput
              id="sfp-new-fn-summary"
              data-testid="new-function-summary-input"
              aria-label="职能说明"
              value={newSummary}
              disabled={createBusy}
              onChange={(event) => setNewSummary(event.target.value)}
            />
            <label className="sfp-field-label" htmlFor="sfp-new-fn-step">
              首个步骤要点（选填，会写入首个修订）
            </label>
            <SfTextarea
              id="sfp-new-fn-step"
              data-testid="new-function-first-step-input"
              aria-label="首个步骤要点"
              value={newFirstStep}
              rows={3}
              maxAutoHeight={120}
              disabled={createBusy}
              onChange={(event) => setNewFirstStep(event.target.value)}
            />
            {createError ? (
              <p className="sfp-inline-error" role="alert" data-testid="new-function-error">
                {createError}
              </p>
            ) : null}
          </div>
        </SfDialog>
      ) : null}

      {mountTarget ? (
        <SfDialog
          open
          layoutKind="confirm"
          width={480}
          title={mountTarget.kind === "mount" ? "确认挂载职能" : "确认卸载职能"}
          data-testid="mount-confirm-dialog"
          onClose={() => {
            if (mountBusy) return;
            setMountTarget(null);
            setMountError(null);
          }}
          footer={
            <>
              <SfButton
                size="sm"
                variant="secondary"
                disabled={mountBusy}
                data-testid="mount-confirm-cancel"
                onClick={() => {
                  setMountTarget(null);
                  setMountError(null);
                }}
              >
                取消
              </SfButton>
              <SfButton
                size="sm"
                variant={mountTarget.kind === "mount" ? "primary" : "danger"}
                disabled={mountBusy}
                data-testid="mount-confirm-submit"
                data-sf-cap="fn.mount"
                onClick={() => {
                  void confirmMount();
                }}
              >
                {mountBusy
                  ? mountTarget.kind === "mount"
                    ? "正在挂载…"
                    : "正在卸载…"
                  : mountTarget.kind === "mount"
                    ? "确认挂载"
                    : "确认卸载"}
              </SfButton>
            </>
          }
        >
          <div className="sfp-mount-confirm-body">
            <p className="sfp-mount-confirm-line">
              {mountTarget.kind === "mount"
                ? `为「${partner.name}」挂载「${mountTarget.item.name}」？`
                : `从「${partner.name}」卸载「${mountTarget.item.name}」？`}
            </p>
            <p className="sfp-muted-hint">
              {mountTarget.kind === "mount"
                ? "挂载后，这位伙伴的会话即可使用该已发布职能。"
                : "卸载只解除当前挂载，历史记录不会删除；之后可以重新挂载。"}
            </p>
            {mountError ? (
              <div className="sfp-inline-error" role="alert" data-testid="mount-error">
                <span>{mountError}</span>
                {/FUNCTION_NOT_PUBLISHED|尚未正式发布|尚未发布|not published/i.test(mountError) ? (
                  <span>该职能尚未正式发布，发布后才能挂载。</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </SfDialog>
      ) : null}

      <SfDialog
        open={receiptsOpen}
        layoutKind="reader"
        width={640}
        title="注入回执"
        subtitle={partner.name}
        data-testid="partner-receipts-dialog"
        onClose={() => setReceiptsOpen(false)}
        footer={
          <span className="sfp-panel-foot-note">
            来自伙伴注入回执接口 · 按会话批次分页的记忆注入流水
          </span>
        }
      >
        {receiptsLoading ? (
          <p className="sfp-muted-hint">正在读取注入回执…</p>
        ) : receiptsError ? (
          <div className="sfp-inline-error" role="alert" data-testid="receipts-error">
            <span>读取注入回执失败：{receiptsError}</span>
            <SfButton size="sm" variant="secondary" onClick={() => void loadReceipts()}>
              重试
            </SfButton>
          </div>
        ) : (
          <ReceiptList receipts={receipts} />
        )}
      </SfDialog>
    </div>
  );
}
