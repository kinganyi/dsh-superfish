/**
 * 会话外部接续表单：可独立渲染底部「确认绑定」，也可 embedded 由外层通过 ref 统一提交。
 *
 * 打开/挂载只发 GET（catalog / binding / sessions）；探测、查找目标、配对提示词均只在用户显式点击时发送。
 * 所有用户可读文字字号 >= 15px；根节点为 <section className="sf-slf-root sfal-panel" aria-label="智能体接续">，
 * 绝不渲染 <form>，避免嵌入外层表单时误触提交。
 */
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  LINK_LOCAL_DEVICE,
  LINK_QUICK_TARGET_OPTIONS,
  LINK_TIER_LABEL,
  findLinkTargets,
  getLinkBinding,
  getLinkCatalog,
  linkAccountNeedsConfirmation,
  linkAppDisplayName,
  linkBindingStatusView,
  linkEntryForApp,
  linkRecommended,
  linkTierEvidence,
  linkTierGuidance,
  probeLinkDevice,
  requestWorkbuddyPairing,
  type LinkApp,
  type LinkBinding,
  type LinkCatalog,
  type LinkDevice,
  type LinkEntry,
  type LinkMode,
  type LinkTier,
  type LinkTarget,
  type LinkWorkbuddyPairing,
} from "./api.ts";
import { fetchSuperfish, type SessionDto } from "../api.ts";
import { SidebarSessionCombobox, type SidebarSessionOption } from "./SidebarSessionCombobox.tsx";
import { classifyWorkbuddyBoardState, type WorkbuddyBoardState } from "./device-board-model.ts";
import {
  createDefaultSessionLinkPorts,
  evaluateSessionLinkDraft,
  submitSessionExternalLink,
  type LinkDraftContext,
  type LinkDraftEvaluation,
  type SessionLinkDraft,
  type SessionLinkPorts,
  type UnifiedLinkSubmitResult,
} from "./session-link-submit.ts";

export interface SessionLinkFormProps {
  /** 外部接续绑定的目标 SuperFish 会话；不传且非 embedded 时在表单顶部提供可搜索会话下拉。 */
  sessionUid?: string;
  initialApp?: LinkApp;
  initialMode?: LinkMode;
  initialDeviceId?: string;
  embedded?: boolean;
  /** 外层已取得的会话选项（非项目场景）；不传时组件自行 GET /sessions。 */
  sessionOptions?: readonly { sessionUid: string; label: string }[];
  onSessionUidChange?: (sessionUid: string) => void;
  onResult?: (result: UnifiedLinkSubmitResult) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBlockReasonChange?: (reason: string | null) => void;
}

export interface SessionLinkFormHandle {
  submit: () => Promise<UnifiedLinkSubmitResult>;
  evaluate: () => LinkDraftEvaluation;
  reload: () => Promise<void>;
}

const F15: CSSProperties = { fontSize: 15 };
const F16: CSSProperties = { fontSize: 16 };
const HINT: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ink-2, #5b6070)" };
const WARN: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-danger, #b42318)" };
const OK: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ok, #0f7350)" };
const BTN: CSSProperties = {
  fontSize: 15,
  padding: "6px 12px",
  border: "1px solid var(--sf-border, #c9ccd4)",
  borderRadius: 8,
  background: "var(--sf-surface-subtle, #f3f4f6)",
  color: "var(--sf-ink, #1a1a1a)",
  cursor: "pointer",
};
const PRIMARY: CSSProperties = {
  fontSize: 15,
  padding: "7px 16px",
  border: "1px solid var(--sf-accent, #1f4fd8)",
  borderRadius: 8,
  background: "var(--sf-accent, #1f4fd8)",
  color: "#ffffff",
  fontWeight: 600,
  cursor: "pointer",
};
const INPUT: CSSProperties = {
  fontSize: 15,
  padding: "6px 8px",
  border: "1px solid var(--sf-border, #c9ccd4)",
  borderRadius: 8,
  background: "var(--sf-surface, #ffffff)",
  color: "var(--sf-ink, #1a1a1a)",
  width: "100%",
  boxSizing: "border-box",
};
const CARD: CSSProperties = {
  border: "1px solid var(--sf-border, #d7dae2)",
  borderRadius: 10,
  padding: 10,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  background: "var(--sf-surface, #ffffff)",
  minWidth: 0,
};
const FIELD: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, fontSize: 15 };
const ROW: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };

const SESSION_LINK_FORM_CSS = `
.sf-slf-root { display:flex; flex-direction:column; gap:12px; min-width:0; font-size:15px; color:var(--sf-ink, #1a1a1a); }
.sf-slf-root *, .sf-slf-root button, .sf-slf-root input, .sf-slf-root select, .sf-slf-root textarea, .sf-slf-root option { font-size:15px; }
.sf-slf-root .sf-slf-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(220px, 100%), 1fr)); gap:10px; }
.sf-slf-root .sf-slf-btn { padding:6px 12px; border:1px solid var(--sf-border, #c9ccd4); border-radius:8px; background:var(--sf-surface-subtle, #f3f4f6); color:var(--sf-ink, #1a1a1a); cursor:pointer; }
.sf-slf-root .sf-slf-btn[aria-pressed="true"] { border-color:var(--sf-accent, #1f4fd8); background:var(--sf-accent-soft, #e8f0ff); font-weight:600; }
.sf-slf-root .sf-slf-btn:disabled, .sf-slf-root .sf-slf-primary:disabled { opacity:0.55; cursor:not-allowed; }
.sf-slf-root .sf-slf-primary { padding:7px 16px; border:1px solid var(--sf-accent, #1f4fd8); border-radius:8px; background:var(--sf-accent, #1f4fd8); color:#ffffff; font-weight:600; cursor:pointer; }
.sf-slf-root input[type="text"], .sf-slf-root input:not([type]), .sf-slf-root select { padding:6px 8px; border:1px solid var(--sf-border, #c9ccd4); border-radius:8px; background:var(--sf-surface, #ffffff); color:var(--sf-ink, #1a1a1a); }
.sf-slf-root pre { white-space:pre-wrap; word-break:break-word; margin:0; padding:8px; border:1px solid var(--sf-border, #d7dae2); border-radius:8px; background:var(--sf-surface-subtle, #f7f8fa); max-height:130px; overflow:auto; }
.sf-slf-root ul { margin:0; padding-left:18px; }
.sf-slf-root .sf-slf-hint { color:var(--sf-ink-2, #5b6070); margin:0; }
.sf-slf-root .sf-slf-warn { color:var(--sf-danger, #9a3412); margin:0; }
.sf-slf-root .sf-slf-err { color:var(--sf-danger, #b42318); margin:0; }
.sf-slf-root .sf-slf-ok { color:var(--sf-ok, #0f7350); margin:0; }
.sf-slf-root .sf-slf-scroll { max-height:220px; overflow:auto; display:flex; flex-direction:column; gap:4px; }
`;

const MODE_OPTIONS: ReadonlyArray<{
  readonly value: LinkMode;
  readonly label: string;
  readonly description: string;
}> = [
  { value: "self", label: "本体", description: "由当前会话自己处理" },
  { value: "command", label: "指挥", description: "侧栏会话拆解并指挥目标干活" },
  { value: "direct", label: "程序穿透", description: "你的话原样发给目标，回复原样带回" },
];

/** Sentinel option value while the previously chosen target model has become invalid. */
const STALE_MODEL_OPTION = "__sf_stale_model__";

interface LiveState {
  deviceId: string;
  app: LinkApp;
  linkMode: LinkMode;
  tier: LinkTier | "";
  model: string;
  modelStale: string | null;
  targetMode: "new" | "existing";
  nativeId: string | null;
  targetTitle: string;
  keepContext: boolean;
  accountConfirmed: boolean;
  catalog: LinkCatalog | null;
  catalogLoaded: boolean;
  binding: LinkBinding | null;
  bindingLoaded: boolean;
  bindingError: string | null;
  bindingLoading: boolean;
  targets: readonly LinkTarget[] | null;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return "操作未完成，请稍后重试";
}

function mergeWorkbuddyCatalog(prev: LinkCatalog | null, next: LinkCatalog): LinkCatalog {
  if (!prev) return next;
  const probed = Array.isArray(next?.entries) ? next.entries.filter((item) => item && item.app === "workbuddy") : [];
  if (probed.length === 0) return prev;
  const merged: LinkEntry[] = [];
  let inserted = false;
  for (const item of prev.entries) {
    if (item && item.app === "workbuddy") {
      if (!inserted) {
        merged.push(...probed);
        inserted = true;
      }
    } else {
      merged.push(item);
    }
  }
  if (!inserted) merged.push(...probed);
  return { ...prev, entries: merged };
}

export const SessionLinkForm = forwardRef<SessionLinkFormHandle, SessionLinkFormProps>(function SessionLinkForm(props, ref): ReactNode {
  const {
    embedded = false,
    sessionOptions,
    initialApp,
    initialMode,
    initialDeviceId,
  } = props;
  const embeddedMode = embedded === true;
  const defaultApp: LinkApp = initialApp ?? "dsh";
  const defaultDeviceId = initialDeviceId ?? LINK_LOCAL_DEVICE;
  const defaultMode: LinkMode = initialMode ?? (defaultApp === "dsh" ? "self" : "command");

  const propsRef = useRef(props);
  propsRef.current = props;
  const aliveRef = useRef(true);
  const portRef = useRef<SessionLinkPorts | null>(null);
  if (portRef.current === null) portRef.current = createDefaultSessionLinkPorts();
  const modeGroupName = `sf-slf-mode-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  // 会话选择（仅当外部未传 sessionUid 且非 embedded）
  const [selectedUid, setSelectedUid] = useState("");
  const [sessionText, setSessionText] = useState("");
  /** 点选会话后用户又手动改字：旧 uid 已失效，提示重新从下拉点选。 */
  const [sessionPickInvalidated, setSessionPickInvalidated] = useState(false);
  const [fetchedSessions, setFetchedSessions] = useState<readonly { sessionUid: string; label: string }[] | null>(null);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  // 表单字段
  const [deviceId, setDeviceId] = useState<string>(defaultDeviceId);
  const [app, setApp] = useState<LinkApp>(defaultApp);
  const [linkMode, setLinkMode] = useState<LinkMode>(defaultMode);
  const [tier, setTier] = useState<LinkTier | "">("");
  const [model, setModel] = useState("");
  const [modelStale, setModelStale] = useState<string | null>(null);
  const [targetMode, setTargetMode] = useState<"new" | "existing">("existing");
  const [nativeId, setNativeId] = useState<string | null>(null);
  const [targetTitle, setTargetTitle] = useState("");
  const [selectedTargetLabel, setSelectedTargetLabel] = useState("");
  const [keepContext, setKeepContext] = useState(true);
  const [accountConfirmed, setAccountConfirmed] = useState(false);

  // 目录 / 绑定读取状态
  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [binding, setBinding] = useState<LinkBinding | null>(null);
  const [bindingLoaded, setBindingLoaded] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [bindingLoading, setBindingLoading] = useState(false);

  // 目标查找
  const [query, setQuery] = useState("");
  const [targets, setTargets] = useState<readonly LinkTarget[] | null>(null);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [targetsComplete, setTargetsComplete] = useState(true);

  // 显式探测
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeFailed, setProbeFailed] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);

  // 提交
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<UnifiedLinkSubmitResult | null>(null);
  const submittingRef = useRef(false);
  const resultRef = useRef<UnifiedLinkSubmitResult | null>(null);

  // WorkBuddy 就地接入
  const [wbPairing, setWbPairing] = useState<LinkWorkbuddyPairing | null>(null);
  const [wbPairingError, setWbPairingError] = useState<string | null>(null);
  const [wbPairingBusy, setWbPairingBusy] = useState(false);
  const [wbChecking, setWbChecking] = useState(false);
  const [wbFailedMessage, setWbFailedMessage] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  /** 绑定初始化后自增，用于触发一次推荐档位/绑定档位对齐（即使 entryIdentity 未变）。 */
  const [bindingTierTick, setBindingTierTick] = useState(0);

  // 内部可变引用
  const dirtyRef = useRef(false);
  const autoTierRef = useRef("");
  const pendingBindingTierRef = useRef<LinkTier | null>(null);
  const catalogSeqRef = useRef(0);
  const bindingSeqRef = useRef(0);
  const targetsSeqRef = useRef(0);
  const pairingSeqRef = useRef(0);
  const probeSeqRef = useRef(0);
  const wbCheckSeqRef = useRef(0);
  const submitSeqRef = useRef(0);
  const probeBusyRef = useRef(false);
  const wbPairingBusyRef = useRef(false);
  const wbCheckingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLoadedDeviceRef = useRef("");

  const propUid = typeof props.sessionUid === "string" ? props.sessionUid.trim() : "";
  const effectiveUid = propUid || selectedUid;
  const uidRef = useRef(effectiveUid);
  uidRef.current = effectiveUid;
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;
  const appRef = useRef(app);
  appRef.current = app;
  const queryRef = useRef(query);
  queryRef.current = query;

  const liveRef = useRef<LiveState>({
    deviceId, app, linkMode, tier, model, modelStale, targetMode, nativeId, targetTitle,
    keepContext, accountConfirmed, catalog, catalogLoaded, binding, bindingLoaded, bindingError,
    bindingLoading, targets,
  });
  liveRef.current = {
    deviceId, app, linkMode, tier, model, modelStale, targetMode, nativeId, targetTitle,
    keepContext, accountConfirmed, catalog, catalogLoaded, binding, bindingLoaded, bindingError,
    bindingLoading, targets,
  };

  const needsOwnSelector = propUid.length === 0 && !embeddedMode;
  const hasPropOptions = Array.isArray(sessionOptions);
  const sessionSelectOptions: readonly { sessionUid: string; label: string }[] = hasPropOptions
    ? (sessionOptions ?? [])
    : (fetchedSessions ?? []);
  const comboboxOptions: readonly SidebarSessionOption[] = sessionSelectOptions.map((item) => ({
    value: item.sessionUid,
    label: item.label,
    sessionUid: item.sessionUid,
  }));

  const entry: LinkEntry | null = useMemo(
    () => (catalog ? linkEntryForApp(catalog.entries, app) : null),
    [catalog, app],
  );
  const tierGuide = useMemo(() => linkTierGuidance(entry), [entry]);
  const recommendation = useMemo(() => (entry ? linkRecommended(entry) : null), [entry]);
  const appLabel = linkAppDisplayName(app);
  const verifiedLabels = tierGuide.verified.map((item) => LINK_TIER_LABEL[item]);
  const verifiedText = verifiedLabels.length > 0
    ? `已验证候选：${verifiedLabels.join("、")}（可手动选择）`
    : "已验证候选：暂无可用档位（请先点击探测核验）";
  const recNote = recommendation && recommendation.tier === null && entry?.recommended ? recommendation.note : null;

  const entryIdentity = entry
    ? [
        entry.app,
        entry.scope?.deviceId ?? "",
        entry.scope?.profileId ?? "",
        entry.scope?.workspace ?? "",
        JSON.stringify(entry.capabilities ?? null),
        entry.recommended ?? "",
        deviceId,
        linkMode,
      ].join("|")
    : "";

  const buildDraftNow = (): SessionLinkDraft => {
    const s = liveRef.current;
    return {
      deviceId: s.deviceId,
      app: s.app,
      linkMode: s.linkMode,
      tier: s.tier,
      model: s.modelStale !== null ? s.modelStale : s.model,
      targetMode: s.targetMode,
      nativeId: s.nativeId,
      targetTitle: s.targetTitle,
      keepContext: s.keepContext,
      accountConfirmed: s.accountConfirmed,
    };
  };

  const buildCtxNow = (): LinkDraftContext => {
    const s = liveRef.current;
    return {
      catalog: s.catalog,
      catalogLoaded: s.catalogLoaded,
      binding: s.binding,
      bindingLoaded: s.bindingLoaded,
      bindingError: s.bindingError !== null,
      bindingLoading: s.bindingLoading,
      targetOptions: s.targets,
    };
  };

  const markDirty = (): void => {
    if (!dirtyRef.current) {
      dirtyRef.current = true;
      propsRef.current.onDirtyChange?.(true);
    }
  };

  const clearCopyTimer = (): void => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const applyBindingInit = useCallback((next: LinkBinding | null): void => {
    if (dirtyRef.current) return;
    if (!next) return;
    setDeviceId(next.deviceId);
    setApp(next.app);
    setLinkMode(next.mode);
    setTier(next.tier);
    setModel(next.model ?? "");
    setModelStale(null);
    setTargetTitle(next.title);
    setNativeId(next.nativeId);
    setTargetMode(next.nativeId ? "existing" : "new");
    setSelectedTargetLabel("");
    setKeepContext(next.keepContext);
    setAccountConfirmed(false);
    autoTierRef.current = "";
    pendingBindingTierRef.current = next.mode === "self" ? null : next.tier;
    setBindingTierTick((tick) => tick + 1);
  }, []);

  const loadCatalog = useCallback(async (forDevice: string, forUid: string): Promise<void> => {
    const seq = ++catalogSeqRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    const res = await getLinkCatalog({ deviceId: forDevice, ...(forUid ? { sessionUid: forUid } : {}) });
    if (!aliveRef.current || seq !== catalogSeqRef.current || deviceIdRef.current !== forDevice || uidRef.current !== forUid) return;
    setCatalogLoading(false);
    if (!res.ok) {
      setCatalogError(res.message);
      return;
    }
    if (!res.data || !Array.isArray(res.data.entries)) {
      setCatalogError("返回的探测结果格式无效");
      return;
    }
    setCatalog(res.data);
    setCatalogLoaded(true);
    const deviceChanged = lastLoadedDeviceRef.current !== forDevice;
    lastLoadedDeviceRef.current = forDevice;
    if (deviceChanged && !linkEntryForApp(res.data.entries, appRef.current)) {
      const fallback = linkEntryForApp(res.data.entries, "dsh")
        ? "dsh"
        : LINK_QUICK_TARGET_OPTIONS.find((option) => linkEntryForApp(res.data.entries, option.app) !== null)?.app ?? null;
      if (fallback && fallback !== appRef.current) {
        setApp(fallback);
        setTier("");
        setModel("");
        setModelStale(null);
        setNativeId(null);
        setSelectedTargetLabel("");
        setTargets(null);
        setTargetsError(null);
        setTargetsComplete(true);
        setQuery("");
        autoTierRef.current = "";
        pendingBindingTierRef.current = null;
      }
    }
  }, []);

  const loadBinding = useCallback(async (forUid: string): Promise<void> => {
    const seq = ++bindingSeqRef.current;
    setBindingLoading(true);
    setBindingError(null);
    setBindingLoaded(false);
    const res = await getLinkBinding(forUid);
    if (!aliveRef.current || seq !== bindingSeqRef.current || forUid !== uidRef.current) return;
    setBindingLoading(false);
    setBindingLoaded(true);
    if (!res.ok) {
      setBindingError(res.message);
      return;
    }
    const next = res.data?.binding ?? null;
    setBinding(next);
    setBindingError(null);
    if (!dirtyRef.current) applyBindingInit(next);
  }, [applyBindingInit]);

  // 挂载/卸载生命周期
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      catalogSeqRef.current++;
      bindingSeqRef.current++;
      targetsSeqRef.current++;
      pairingSeqRef.current++;
      probeSeqRef.current++;
      wbCheckSeqRef.current++;
      submitSeqRef.current++;
      clearCopyTimer();
    };
  }, []);

  // sessionUid 变化：重置表单并读取该会话的绑定
  useEffect(() => {
    dirtyRef.current = false;
    autoTierRef.current = "";
    pendingBindingTierRef.current = null;
    catalogSeqRef.current++;
    bindingSeqRef.current++;
    targetsSeqRef.current++;
    pairingSeqRef.current++;
    probeSeqRef.current++;
    wbCheckSeqRef.current++;
    submitSeqRef.current++;
    submittingRef.current = false;
    probeBusyRef.current = false;
    wbPairingBusyRef.current = false;
    wbCheckingRef.current = false;
    setSubmitting(false);
    setDeviceId(defaultDeviceId);
    setApp(defaultApp);
    setLinkMode(defaultMode);
    setTier("");
    setModel("");
    setModelStale(null);
    setTargetMode("existing");
    setNativeId(null);
    setTargetTitle("");
    setSelectedTargetLabel("");
    setKeepContext(true);
    setAccountConfirmed(false);
    setQuery("");
    setTargets(null);
    setTargetsLoading(false);
    setTargetsError(null);
    setTargetsComplete(true);
    setProbeBusy(false);
    setProbeFailed(false);
    setProbeError(null);
    setProbeNotice(null);
    setWbPairing(null);
    setWbPairingError(null);
    setWbPairingBusy(false);
    setWbChecking(false);
    setWbFailedMessage(null);
    setCopiedKind(null);
    setCopyError(null);
    setResult(null);
    resultRef.current = null;
    setBinding(null);
    setBindingLoaded(false);
    setBindingError(null);
    setBindingLoading(false);
    if (effectiveUid) void loadBinding(effectiveUid);
  }, [effectiveUid, loadBinding, defaultDeviceId, defaultApp, defaultMode]);

  // 设备 / 会话变化：只读 GET 目录
  useEffect(() => {
    void loadCatalog(deviceId, effectiveUid);
  }, [deviceId, effectiveUid, loadCatalog]);

  // 未传 sessionUid 且非 embedded 时自行 GET /sessions 拉取真实会话
  useEffect(() => {
    if (!needsOwnSelector || hasPropOptions || fetchedSessions !== null) return;
    let alive = true;
    setSessionsLoading(true);
    setSessionsError(null);
    void fetchSuperfish<SessionDto[]>("/sessions").then((res) => {
      if (!alive) return;
      setSessionsLoading(false);
      if (!res.ok) {
        setSessionsError(res.message);
        return;
      }
      const list = Array.isArray(res.data) ? res.data : [];
      setFetchedSessions(
        list
          .filter((item) => item && typeof item.sessionUid === "string")
          .map((item) => ({ sessionUid: item.sessionUid, label: item.title || `会话 ${item.sessionId}` })),
      );
    });
    return () => {
      alive = false;
    };
  }, [needsOwnSelector, hasPropOptions, fetchedSessions]);

  // 推荐档位预填：只取「推荐且证据可用」的档位；推荐不可用时留空并展示 rec.note，绝不自动降档。
  // 已有绑定初始化时沿用绑定档位（若已不可用则留空），不覆盖成别的档位。
  useEffect(() => {
    if (linkMode === "self" || !entry) return;
    const pending = pendingBindingTierRef.current;
    if (autoTierRef.current === entryIdentity && pending === null) return;
    autoTierRef.current = entryIdentity;
    pendingBindingTierRef.current = null;
    if (pending !== null) {
      setTier(linkTierEvidence(entry, pending) === "available" ? pending : "");
      return;
    }
    const rec = linkRecommended(entry);
    setTier(rec.tier ?? "");
  }, [entry, entryIdentity, linkMode, bindingTierTick]);

  // 目录刷新后旧档位不再有可用证据：清空，不做静默替换。
  useEffect(() => {
    if (tier && linkTierEvidence(entry, tier) !== "available") setTier("");
  }, [entry, tier]);

  // 目录刷新移除已选目标模型：清空并标记失效，阻断提交直到用户明确重选。
  useEffect(() => {
    if (!catalog || !entry) return;
    if (model === "") return;
    const models = entry.capabilities && Array.isArray(entry.capabilities.models) ? entry.capabilities.models : [];
    if (models.includes(model)) return;
    setModel("");
    setModelStale(model);
  }, [catalog, entry, model]);

  const evaluateNow = (): LinkDraftEvaluation => {
    const uid = uidRef.current;
    const draft = buildDraftNow();
    if (!uid) {
      return { ok: false, reason: "请先选择要接续的会话", effectiveLinkMode: draft.linkMode, isNoop: false, resolvedTier: draft.tier };
    }
    return evaluateSessionLinkDraft(draft, buildCtxNow());
  };

  const reloadNow = async (): Promise<void> => {
    const uid = uidRef.current;
    if (uid) await loadBinding(uid);
    await loadCatalog(deviceIdRef.current, uid);
  };

  const submitNow = async (): Promise<UnifiedLinkSubmitResult> => {
    if (submittingRef.current) {
      return {
        ok: false,
        linkStatus: "failed",
        binding: liveRef.current.binding ?? null,
        reason: "正在保存，请稍候",
        message: "正在保存，请稍候",
      };
    }
    const uid = uidRef.current;
    if (!uid) {
      const res: UnifiedLinkSubmitResult = {
        ok: false,
        linkStatus: "failed",
        binding: liveRef.current.binding ?? null,
        reason: "请先选择要接续的会话",
        message: "请先选择要接续的会话",
      };
      setResult(res);
      resultRef.current = res;
      propsRef.current.onResult?.(res);
      return res;
    }
    const draft = buildDraftNow();
    const ctx = buildCtxNow();
    const submitSeq = ++submitSeqRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    let res: UnifiedLinkSubmitResult;
    try {
      res = await submitSessionExternalLink(portRef.current!, uid, draft, ctx);
    } catch (error) {
      const message = errorMessage(error);
      res = { ok: false, linkStatus: "failed", binding: ctx.binding ?? null, reason: message, message };
    }
    const submitCurrent = submitSeq === submitSeqRef.current;
    if (submitCurrent) {
      submittingRef.current = false;
      if (aliveRef.current) setSubmitting(false);
    }
    // 提交进行中若已切换目标会话（standalone 下拉改选/改字）或卸载：旧结果不得回填新会话的绑定与结果区。
    if (!aliveRef.current || !submitCurrent || uidRef.current !== uid) return res;
    if (res.ok) {
      setBinding(res.binding ?? null);
      setBindingLoaded(true);
      setBindingError(null);
    }
    setResult(res);
    resultRef.current = res;
    propsRef.current.onResult?.(res);
    return res;
  };

  const submitRef = useRef(submitNow);
  submitRef.current = submitNow;
  const evaluateRef = useRef(evaluateNow);
  evaluateRef.current = evaluateNow;
  const reloadRef = useRef(reloadNow);
  reloadRef.current = reloadNow;

  useImperativeHandle(ref, () => ({
    submit: () => submitRef.current(),
    evaluate: () => evaluateRef.current(),
    reload: () => reloadRef.current(),
  }), []);

  // 渲染期评估：用于按钮禁用、阻断原因展示与同步给外层。
  const renderDraft: SessionLinkDraft = buildDraftNow();
  const renderEvaluation: LinkDraftEvaluation = effectiveUid
    ? evaluateSessionLinkDraft(renderDraft, buildCtxNow())
    : { ok: false, reason: "请先选择要接续的会话", effectiveLinkMode: linkMode, isNoop: false, resolvedTier: tier };
  const blockReason = renderEvaluation.ok ? null : renderEvaluation.reason;

  useEffect(() => {
    propsRef.current.onBlockReasonChange?.(blockReason);
  }, [blockReason]);

  // ── 事件处理 ────────────────────────────────────────────────────────────────

  const handleSessionTextChange = (text: string): void => {
    setSessionText(text);
    if (selectedUid) {
      // 手动改字立即作废已点选的目标 uid，防「显示 A 实际绑 B」；需重新从下拉点选。
      setSelectedUid("");
      setSessionPickInvalidated(true);
      catalogSeqRef.current++;
      bindingSeqRef.current++;
      targetsSeqRef.current++;
      probeSeqRef.current++;
      wbCheckSeqRef.current++;
      pairingSeqRef.current++;
      submitSeqRef.current++;
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleSessionSelect = (option: SidebarSessionOption | null): void => {
    if (!option) return;
    const nextUid = (option.sessionUid ?? option.value ?? "").trim();
    if (!nextUid) return;
    // 显式切换目标会话：立即作废旧会话在途的目录/绑定/查找/探测/提交回写。
    catalogSeqRef.current++;
    bindingSeqRef.current++;
    targetsSeqRef.current++;
    probeSeqRef.current++;
    wbCheckSeqRef.current++;
    pairingSeqRef.current++;
    submitSeqRef.current++;
    submittingRef.current = false;
    setSubmitting(false);
    setSelectedUid(nextUid);
    setSessionText(option.label);
    setSessionPickInvalidated(false);
    propsRef.current.onSessionUidChange?.(nextUid);
  };

  const changeDevice = (next: string): void => {
    if (next === deviceId) return;
    markDirty();
    targetsSeqRef.current++;
    setTargetsLoading(false);
    probeSeqRef.current++;
    probeBusyRef.current = false;
    setProbeBusy(false);
    wbCheckSeqRef.current++;
    wbCheckingRef.current = false;
    setWbChecking(false);
    pairingSeqRef.current++;
    wbPairingBusyRef.current = false;
    setWbPairingBusy(false);
    setDeviceId(next);
    setTier("");
    // 保留已选目标模型：目录刷新后若新设备不再提供该模型，由 modelStale 守卫如实阻断，
    // 绝不静默替换成默认模型；仅当应用被迫回落到其他应用时才清空模型（见 loadCatalog）。
    setNativeId(null);
    setSelectedTargetLabel("");
    setTargets(null);
    setTargetsError(null);
    setTargetsComplete(true);
    setQuery("");
    setAccountConfirmed(false);
    setProbeFailed(false);
    setProbeError(null);
    setProbeNotice(null);
    setWbPairing(null);
    setWbPairingError(null);
    setWbFailedMessage(null);
    autoTierRef.current = "";
    pendingBindingTierRef.current = null;
  };

  const changeApp = (next: LinkApp): void => {
    if (next === app) return;
    markDirty();
    targetsSeqRef.current++;
    setTargetsLoading(false);
    probeSeqRef.current++;
    probeBusyRef.current = false;
    setProbeBusy(false);
    wbCheckSeqRef.current++;
    wbCheckingRef.current = false;
    setWbChecking(false);
    pairingSeqRef.current++;
    wbPairingBusyRef.current = false;
    setWbPairingBusy(false);
    setApp(next);
    setTier("");
    setModel("");
    setModelStale(null);
    setNativeId(null);
    setSelectedTargetLabel("");
    setTargets(null);
    setTargetsError(null);
    setTargetsComplete(true);
    setAccountConfirmed(false);
    setProbeFailed(false);
    setProbeError(null);
    setProbeNotice(null);
    setWbPairing(null);
    setWbPairingError(null);
    setWbFailedMessage(null);
    autoTierRef.current = "";
    pendingBindingTierRef.current = null;
    if (linkMode !== "self" && catalog) {
      const nextEntry = linkEntryForApp(catalog.entries, next);
      if (nextEntry) {
        // 只取「推荐且证据可用」的档位；推荐不可用则留空，由 rec.note 提示用户手动选择。
        setTier(linkRecommended(nextEntry).tier ?? "");
        autoTierRef.current = [
          nextEntry.app,
          nextEntry.scope?.deviceId ?? "",
          nextEntry.scope?.profileId ?? "",
          nextEntry.scope?.workspace ?? "",
          JSON.stringify(nextEntry.capabilities ?? null),
          nextEntry.recommended ?? "",
          deviceId,
          linkMode,
        ].join("|");
      }
    }
  };

  const changeMode = (next: LinkMode): void => {
    if (next === linkMode) return;
    if (next === "command" && catalog?.commandReady !== true) return;
    if (next === "direct" && catalog?.directReady !== true) return;
    markDirty();
    setLinkMode(next);
    // 切换协作模式（指挥/程序穿透/本体）保留已选目标 nativeId、候选列表与目标标题：
    // nativeId 是目标应用里的会话标识，与投递模式无关；仅切到 self 时隐藏外部区，切回后草稿仍在。
    if (next !== "self") {
      autoTierRef.current = "";
      setTier("");
    }
    setAccountConfirmed(false);
  };

  const changeTargetMode = (next: "new" | "existing"): void => {
    if (next === targetMode) return;
    if (next === "new" && entry && entry.capabilities?.create === false) return;
    markDirty();
    setTargetMode(next);
    setNativeId(null);
    setSelectedTargetLabel("");
    setTargetsError(null);
    if (next === "new") {
      if (!targetTitle.trim()) setTargetTitle("新目标会话");
    } else {
      setTargetTitle("");
    }
  };

  const searchTargets = async (): Promise<void> => {
    const uid = uidRef.current;
    if (!uid || targetsLoading) return;
    const forDevice = deviceIdRef.current;
    const forApp = appRef.current;
    const seq = ++targetsSeqRef.current;
    setTargetsLoading(true);
    setTargetsError(null);
    const res = await findLinkTargets({
      sessionUid: uid,
      deviceId: forDevice,
      app: forApp,
      query: queryRef.current,
    });
    if (!aliveRef.current || seq !== targetsSeqRef.current
      || deviceIdRef.current !== forDevice || appRef.current !== forApp || uidRef.current !== uid) return;
    setTargetsLoading(false);
    if (!res.ok) {
      setTargetsError(res.message);
      return;
    }
    const list = Array.isArray(res.data?.targets) ? res.data.targets : [];
    setTargets(list);
    setTargetsComplete(res.data?.complete !== false);
  };

  const pickTarget = (target: LinkTarget): void => {
    markDirty();
    setNativeId(target.nativeId);
    setTargetTitle(target.title || "");
    setSelectedTargetLabel(target.title || "");
    setAccountConfirmed(false);
  };

  const probeCurrent = async (): Promise<void> => {
    const uid = uidRef.current;
    if (!uid || probeBusyRef.current) return;
    const forDevice = deviceIdRef.current;
    const probeSeq = ++probeSeqRef.current;
    const writeSeq = ++catalogSeqRef.current;
    probeBusyRef.current = true;
    setProbeBusy(true);
    setProbeError(null);
    setProbeNotice(null);
    const isCurrentProbe = (): boolean =>
      aliveRef.current && probeSeq === probeSeqRef.current && deviceIdRef.current === forDevice && uidRef.current === uid;
    let rejected = false;
    let failure = "探测当前设备失败：操作未完成，请稍后重试";
    try {
      const res = await probeLinkDevice({ deviceId: forDevice, sessionUid: uid });
      // 设备/会话已切换：直接丢弃结果，绝不作废新设备的新 GET，也绝不覆盖新目录。
      if (!isCurrentProbe()) return;
      probeBusyRef.current = false;
      setProbeBusy(false);
      if (!res.ok) {
        rejected = true;
        failure = `探测当前设备失败：${res.message}`;
      } else if (!res.data || !Array.isArray(res.data.entries)) {
        rejected = true;
        failure = "探测当前设备失败：返回的探测结果格式无效";
      } else {
        setProbeFailed(false);
        if (writeSeq === catalogSeqRef.current) {
          setCatalogLoading(false);
          setCatalogError(null);
          setCatalog(res.data);
          setCatalogLoaded(true);
          setProbeNotice("当前设备探测已完成（仅核实能力证据，不会自动保存绑定或发送消息）。");
        }
      }
    } catch (error) {
      if (!isCurrentProbe()) return;
      probeBusyRef.current = false;
      setProbeBusy(false);
      rejected = true;
      failure = `探测当前设备失败：${errorMessage(error)}`;
    }
    if (rejected && isCurrentProbe()) {
      setProbeFailed(true);
      setProbeError(failure);
    }
  };

  const getWbPairing = async (): Promise<void> => {
    const uid = uidRef.current;
    if (!uid || wbPairingBusyRef.current) return;
    const forApp = appRef.current;
    const forDevice = deviceIdRef.current;
    wbPairingBusyRef.current = true;
    setWbPairingBusy(true);
    setWbPairingError(null);
    const seq = ++pairingSeqRef.current;
    const isCurrentPairing = (): boolean =>
      aliveRef.current && seq === pairingSeqRef.current
      && uidRef.current === uid && appRef.current === forApp && deviceIdRef.current === forDevice;
    setWbPairing(null);
    setCopiedKind(null);
    setCopyError(null);
    clearCopyTimer();
    try {
      const res = await requestWorkbuddyPairing(uid);
      if (!isCurrentPairing()) return;
      wbPairingBusyRef.current = false;
      setWbPairingBusy(false);
      if (!res.ok) {
        setWbPairingError(res.message);
        return;
      }
      setWbPairing(res.data);
      setWbFailedMessage(null);
    } catch (error) {
      if (!isCurrentPairing()) return;
      wbPairingBusyRef.current = false;
      setWbPairingBusy(false);
      setWbPairingError(errorMessage(error));
    }
  };

  const checkWbStatus = async (): Promise<void> => {
    const uid = uidRef.current;
    if (!uid || wbCheckingRef.current) return;
    const forDevice = deviceIdRef.current;
    const forApp = appRef.current;
    const checkSeq = ++wbCheckSeqRef.current;
    const writeSeq = ++catalogSeqRef.current;
    wbCheckingRef.current = true;
    setWbChecking(true);
    const isCurrentCheck = (): boolean =>
      aliveRef.current && checkSeq === wbCheckSeqRef.current
      && uidRef.current === uid && deviceIdRef.current === forDevice && appRef.current === forApp;
    try {
      const res = await probeLinkDevice({ deviceId: forDevice, app: "workbuddy", sessionUid: uid });
      if (!isCurrentCheck()) return;
      wbCheckingRef.current = false;
      setWbChecking(false);
      if (!res.ok) {
        setWbFailedMessage(res.message);
        return;
      }
      setWbFailedMessage(null);
      if (res.data && Array.isArray(res.data.entries) && writeSeq === catalogSeqRef.current) {
        setCatalogLoading(false);
        setCatalogError(null);
        setCatalog((prev) => mergeWorkbuddyCatalog(prev, res.data));
        setCatalogLoaded(true);
      }
    } catch (error) {
      if (!isCurrentCheck()) return;
      wbCheckingRef.current = false;
      setWbChecking(false);
      setWbFailedMessage(errorMessage(error));
    }
  };

  const copyText = async (kind: string, text: string): Promise<void> => {
    let ok = false;
    try {
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (clipboard && typeof clipboard.writeText === "function") {
        await clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!aliveRef.current) return;
    clearCopyTimer();
    if (ok) {
      setCopiedKind(kind);
      setCopyError(null);
    } else {
      setCopiedKind(null);
      setCopyError("复制失败，请手动选中文字复制");
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!aliveRef.current) return;
      setCopiedKind(null);
      setCopyError(null);
    }, 4000);
  };

  // ── 渲染辅助 ──────────────────────────────────────────────────────────────────

  const deviceOptions: readonly LinkDevice[] = useMemo(() => {
    const base: readonly LinkDevice[] = catalog && Array.isArray(catalog.devices) && catalog.devices.length > 0
      ? catalog.devices
      : [{ deviceId: LINK_LOCAL_DEVICE, label: "本机", online: true }];
    const seen = new Set<string>();
    const list: LinkDevice[] = [];
    for (const device of base) {
      if (!device || typeof device.deviceId !== "string" || seen.has(device.deviceId)) continue;
      seen.add(device.deviceId);
      list.push(device);
    }
    if (!seen.has(deviceId)) {
      list.unshift({ deviceId, label: deviceId === LINK_LOCAL_DEVICE ? "本机" : deviceId, online: true });
    }
    return list;
  }, [catalog, deviceId]);

  const deviceLabel = (device: LinkDevice): string => {
    const state = device.onlineState ?? (device.online ? "online" : "offline");
    const base = device.label || device.deviceId;
    if (device.deviceId === LINK_LOCAL_DEVICE) return base;
    return `${base}（${state === "online" ? "在线" : state === "unverified" ? "待确认" : "离线"}）`;
  };

  const currentDeviceName = deviceOptions.find((device) => device.deviceId === deviceId)?.label || deviceId;
  const bindingStatusText = binding ? linkBindingStatusView(binding.status, binding.app)?.text ?? binding.status : null;
  const wbState: WorkbuddyBoardState = classifyWorkbuddyBoardState(entry, wbFailedMessage);
  const external = linkMode !== "self";
  const modeDescription = MODE_OPTIONS.find((item) => item.value === linkMode)?.description ?? "";
  const modelOptions: readonly string[] = entry && entry.capabilities && Array.isArray(entry.capabilities.models)
    ? entry.capabilities.models
    : [];
  const accountNeedsConfirm = linkAccountNeedsConfirmation(app);
  const canCreateTarget = entry ? entry.capabilities?.create !== false : true;

  return (
    <section className="sf-slf-root sfal-panel" aria-label="智能体接续" aria-busy={catalogLoading || bindingLoading || submitting}>
      <style>{SESSION_LINK_FORM_CSS}</style>

      <div className="sf-slf-between" style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
        <div aria-label="当前绑定" style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          {binding ? (
            <>
              <strong style={F15}>{binding.title || "未命名绑定"}</strong>
              <span style={HINT}>{bindingStatusText}</span>
            </>
          ) : (
            <span style={{ ...F15, fontWeight: 600 }}>当前为本机本体</span>
          )}
        </div>
        <button
          type="button"
          className="sf-slf-btn"
          style={BTN}
          disabled={bindingLoading || submitting}
          onClick={() => { const uid = uidRef.current; if (uid) void loadBinding(uid); else void reloadNow(); }}
        >
          刷新绑定
        </button>
      </div>

      {needsOwnSelector && (
        <div className="sf-slf-card" style={CARD}>
          <label style={FIELD}>
            <span style={{ ...F15, fontWeight: 600 }}>侧栏会话</span>
            <SidebarSessionCombobox
              value={sessionText}
              options={comboboxOptions}
              loading={sessionsLoading}
              allowCreate={false}
              ariaLabel="侧栏会话"
              placeholder="点下拉选择要接续的会话，也可输入关键字筛选"
              hintText="点下拉直接选择要接续的会话，也可输入关键字筛选"
              onChange={handleSessionTextChange}
              onSelect={handleSessionSelect}
            />
          </label>
          {sessionPickInvalidated && (
            <p className="sf-slf-hint sfal-hint" role="status" style={WARN}>文字已修改，请从下拉点选要接续的会话</p>
          )}
          {sessionsError && <p role="alert" style={WARN}>{`读取会话列表失败：${sessionsError}`}</p>}
        </div>
      )}

      <div className="sf-slf-section" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <h3 className="sf-slf-h3" style={{ fontSize: 15, margin: 0 }}>选择接续目标</h3>

        <div className="sf-slf-grid">
          <label style={FIELD}>
            <span style={F15}>设备</span>
            <select
              aria-label="接续设备"
              value={deviceId}
              disabled={submitting}
              onChange={(event) => changeDevice(event.target.value)}
              style={INPUT}
            >
              {deviceOptions.map((device) => (
                <option key={device.deviceId} value={device.deviceId} style={F15}>{deviceLabel(device)}</option>
              ))}
            </select>
          </label>
          <label style={FIELD}>
            <span style={F15}>运行 Agent</span>
            <select
              aria-label="目标应用"
              value={app}
              disabled={submitting}
              onChange={(event) => changeApp(event.target.value as LinkApp)}
              style={INPUT}
            >
              {LINK_QUICK_TARGET_OPTIONS.map((option) => (
                <option key={option.app} value={option.app} style={F15}>{option.label}</option>
              ))}
            </select>
          </label>
        </div>

        <div role="radiogroup" aria-label="协作模式" style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
          {MODE_OPTIONS.map((item) => {
            const disabled = submitting
              || (item.value === "command" && catalog?.commandReady !== true)
              || (item.value === "direct" && catalog?.directReady !== true);
            return (
              <div key={item.value} style={{ flex: "1 1 170px", minWidth: 0 }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 15, cursor: disabled ? "not-allowed" : "pointer" }}>
                  <input
                    type="radio"
                    name={modeGroupName}
                    value={item.value}
                    checked={linkMode === item.value}
                    disabled={disabled}
                    onChange={() => changeMode(item.value)}
                    style={F15}
                  />
                  <span style={{ ...F15, fontWeight: 600 }}>{item.label}</span>
                </label>
                <p style={{ ...HINT, margin: "2px 0 0" }}>{item.description}</p>
              </div>
            );
          })}
        </div>
        <p style={HINT}>{`当前模式：${modeDescription}`}</p>

        {!external && (
          <p className="sf-slf-hint sfal-hint" style={HINT}>切回本体后，该会话的消息将由本机自己处理；若之前绑定过外部目标，点底部确认会解除外部绑定。</p>
        )}

        {external && (
          <>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {entry?.scope ? (
                <span style={{ ...F15, color: "var(--sf-ok, #0f7350)" }}>程序/配置域：已核实</span>
              ) : (
                <span style={HINT}>程序/配置域：未核实</span>
              )}
              <button
                type="button"
                className="sf-slf-btn"
                style={BTN}
                disabled={probeBusy || submitting || !effectiveUid}
                onClick={() => void probeCurrent()}
              >
                {probeBusy ? "正在探测…" : probeFailed ? "重新探测" : "探测当前设备应用"}
              </button>
              {probeNotice && <span role="status" style={OK}>{probeNotice}</span>}
            </div>
            {probeError && <div role="alert" style={WARN}>{probeError}</div>}
            {catalogError && <div role="alert" style={WARN}>{`读取应用失败：${catalogError}`}</div>}
            {bindingError && <div role="alert" style={WARN}>{`读取当前绑定失败：${bindingError}`}</div>}

            <div style={CARD}>
              <strong style={F15}>{`${appLabel} 能力说明`}</strong>
              <ul aria-label={`${appLabel} 四档能力`} style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
                {tierGuide.ordered.map((item) => (
                  <li key={item.tier} style={F15}>
                    {`${item.label}：${item.evidenceLabel}${item.reason ? `：${item.reason}` : ""}`}
                  </li>
                ))}
              </ul>
              <p aria-label={`${appLabel} 已验证档位候选`} style={HINT}>{verifiedText}</p>
              {recNote && <p style={HINT}>{recNote}</p>}
              <label style={FIELD}>
                <span style={F15}>接续档位</span>
                <select
                  aria-label="接续档位"
                  value={tier}
                  disabled={submitting}
                  onChange={(event) => {
                    const next = event.target.value as LinkTier | "";
                    markDirty();
                    setTier(next);
                    autoTierRef.current = entryIdentity;
                  }}
                  style={INPUT}
                >
                  <option value="" disabled style={F15}>请选择可用档位</option>
                  {tierGuide.ordered.map((item) => (
                    <option key={item.tier} value={item.tier} disabled={!item.available} style={F15}>
                      {item.available ? item.label : `${item.label}（${item.evidenceLabel}）`}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div style={CARD}>
              <strong style={F15}>目标会话</strong>
              <div style={ROW}>
                <button
                  type="button"
                  className="sf-slf-btn"
                  style={BTN}
                  aria-pressed={targetMode === "new"}
                  disabled={!canCreateTarget}
                  onClick={() => changeTargetMode("new")}
                >
                  新建目标
                </button>
                <button
                  type="button"
                  className="sf-slf-btn"
                  style={BTN}
                  aria-pressed={targetMode === "existing"}
                  onClick={() => changeTargetMode("existing")}
                >
                  接续原会话
                </button>
              </div>
              {!canCreateTarget && targetMode === "new" && (
                <p style={WARN}>该应用当前不支持新建目标会话，请选择接续原会话。</p>
              )}
              {targetMode === "existing" && (
                <>
                  <div style={ROW}>
                    <input
                      type="text"
                      aria-label="查找原会话"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="输入关键字查找目标应用里的已有会话"
                      style={{ ...INPUT, flex: "1 1 200px", width: "auto" }}
                    />
                    <button
                      type="button"
                      className="sf-slf-btn"
                      style={BTN}
                      disabled={targetsLoading || submitting || !effectiveUid}
                      onClick={() => void searchTargets()}
                    >
                      {targetsLoading ? "正在查找…" : "查找目标"}
                    </button>
                  </div>
                  {targetsError && <div role="alert" style={WARN}>{`查找目标会话失败：${targetsError}`}</div>}
                  {targets !== null && (
                    <div className="sf-slf-scroll" aria-label="目标会话候选列表">
                      {targets.length === 0 ? (
                        <p style={HINT}>没有找到匹配的目标会话。</p>
                      ) : (
                        targets.map((target) => (
                          <button
                            key={target.nativeId}
                            type="button"
                            className="sf-slf-btn"
                            style={{ ...BTN, textAlign: "left", ...(nativeId === target.nativeId ? { border: "1px solid var(--sf-accent, #1f4fd8)", fontWeight: 600 } : {}) }}
                            aria-pressed={nativeId === target.nativeId}
                            onClick={() => pickTarget(target)}
                          >
                            {target.title || target.nativeId}
                          </button>
                        ))
                      )}
                      {targetsComplete === false && <p style={HINT}>目标列表可能不完整，可缩小关键字后再查。</p>}
                    </div>
                  )}
                  {(selectedTargetLabel || nativeId) && (
                    <p style={HINT}>{`已选目标会话：${selectedTargetLabel || nativeId}`}</p>
                  )}
                </>
              )}
              {targetMode === "new" && (
                <>
                  <label style={FIELD}>
                    <span style={F15}>目标会话名称</span>
                    <input
                      type="text"
                      aria-label="目标会话名称"
                      value={targetTitle}
                      onChange={(event) => { markDirty(); setTargetTitle(event.target.value); setAccountConfirmed(false); }}
                      style={INPUT}
                    />
                  </label>
                  <p style={HINT}>将在目标应用新建一个目标会话（保存绑定时创建关联，不自动发测试消息）。</p>
                </>
              )}
            </div>

            <div style={CARD}>
              <label style={FIELD}>
                <span style={F15}>目标模型</span>
                <select
                  aria-label="目标模型"
                  value={modelStale !== null ? STALE_MODEL_OPTION : model}
                  disabled={submitting}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === STALE_MODEL_OPTION) return;
                    markDirty();
                    setModelStale(null);
                    setModel(next);
                  }}
                  style={INPUT}
                >
                  {modelStale !== null ? (
                    <>
                      <option value={STALE_MODEL_OPTION} disabled style={F15}>请重新选择目标模型（原「{modelStale}」已失效）</option>
                      <option value="" style={F15}>明确选择：由目标应用决定</option>
                    </>
                  ) : (
                    <option value="" style={F15}>由目标应用决定（默认）</option>
                  )}
                  {modelOptions.map((name) => (
                    <option key={name} value={name} style={F15}>{name}</option>
                  ))}
                </select>
              </label>
              {modelStale !== null && (
                <p role="alert" style={WARN}>
                  {`目标模型「${modelStale}」已失效，请重新选择目标模型，或选择「由目标应用决定」`}
                </p>
              )}
            </div>

            <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 15 }}>
                <input
                  type="checkbox"
                  aria-label="保留目标级上下文"
                  checked={keepContext}
                  disabled={submitting}
                  onChange={(event) => { markDirty(); setKeepContext(event.target.checked); }}
                  style={F15}
                />
                <span style={F15}>保留目标级上下文</span>
              </label>
              {accountNeedsConfirm && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 15 }}>
                  <input
                    type="checkbox"
                    aria-label="已在目标应用核对当前账号与目标会话归属"
                    checked={accountConfirmed}
                    disabled={submitting}
                    onChange={(event) => { markDirty(); setAccountConfirmed(event.target.checked); }}
                    style={F15}
                  />
                  <span style={F15}>我已在目标应用中核对当前账号与目标会话归属</span>
                </label>
              )}
            </div>

            {app === "workbuddy" && (
              <div className="sf-slf-card" style={CARD} aria-label="WorkBuddy 接入">
                <strong style={F15}>WorkBuddy 接入</strong>
                {wbState === "ready" ? (
                  <p style={OK}>WorkBuddy 已配对并可接单</p>
                ) : (
                  <>
                    <p style={F15}>WorkBuddy 需先完成接入配对</p>
                    <div style={ROW}>
                      <button
                        type="button"
                        className="sf-slf-btn"
                        style={BTN}
                        disabled={wbPairingBusy || submitting || !effectiveUid}
                        onClick={() => void getWbPairing()}
                      >
                        {wbPairingBusy ? "正在获取配对提示词…" : "获取配对提示词"}
                      </button>
                      <button
                        type="button"
                        className="sf-slf-btn"
                        style={BTN}
                        disabled={wbChecking || submitting || !effectiveUid}
                        onClick={() => void checkWbStatus()}
                      >
                        {wbChecking ? "正在检查连接状态…" : "检查连接状态"}
                      </button>
                    </div>
                  </>
                )}
                {wbPairingError && <div role="alert" style={WARN}>{wbPairingError}</div>}
                {wbPairing && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <strong style={F15}>第 1 步提示词</strong>
                      <pre style={F15}>{wbPairing.setupPrompt}</pre>
                      <div style={ROW}>
                        <button type="button" className="sf-slf-btn" style={BTN} onClick={() => void copyText("wb1", wbPairing.setupPrompt)}>复制第 1 步提示词</button>
                        {copiedKind === "wb1" && <span role="status" style={OK}>已复制</span>}
                      </div>
                      <p style={HINT}>把第 1 步提示词发给 WorkBuddy；配对码请在你本人的 WorkBuddy 新会话里发送。</p>
                      <p style={HINT}>配置文件是 <code style={F15}>mcp.json</code>（不带点），只合并 <code style={F15}>mcpServers</code> 里的 <code style={F15}>superfish-link</code> 一项并保留其他服务；信任需你本人点击。</p>
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <strong style={F15}>第 2 步口令</strong>
                      <pre style={F15}>{wbPairing.pairRunPrompt}</pre>
                      <div style={ROW}>
                        <button type="button" className="sf-slf-btn" style={BTN} onClick={() => void copyText("wb2", wbPairing.pairRunPrompt)}>复制第 2 步口令</button>
                        {copiedKind === "wb2" && <span role="status" style={OK}>已复制</span>}
                      </div>
                      <p style={HINT}>第 2 步请在 WorkBuddy 点「信任」后新建的会话里发送这段口令。</p>
                      {wbState === "paired-idle" && (
                        <div style={ROW}>
                          <button type="button" className="sf-slf-btn" style={BTN} onClick={() => void copyText("wb-reconnect", wbPairing.reconnectPrompt)}>复制继续接单口令</button>
                          {copiedKind === "wb-reconnect" && <span role="status" style={OK}>已复制</span>}
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {copyError && <div role="alert" style={WARN}>{copyError}</div>}
              </div>
            )}

            {(app === "antigravity" || app === "zcode") && deviceId === LINK_LOCAL_DEVICE && (
              <details className="sf-slf-details">
                <summary style={F15}>也可让目标应用当前会话自配置 MCP 接单</summary>
                <p style={{ ...HINT, marginTop: 6 }}>
                  也可让目标应用当前会话自配置 MCP 接单（可在「设置 → 设备与 Agent」生成接入指令）。
                </p>
              </details>
            )}
          </>
        )}

        {blockReason && <p className="sf-slf-hint sfal-hint" style={HINT}>{blockReason}</p>}
      </div>

      {!embeddedMode && (
        <div className="sf-slf-actions" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={ROW}>
            <button
              type="button"
              className="sf-slf-primary"
              style={PRIMARY}
              disabled={renderEvaluation.ok === false || submitting}
              onClick={() => void submitNow()}
            >
              {submitting ? "正在保存…" : "确认绑定"}
            </button>
            <span style={HINT}>{`当前设备：${currentDeviceName}`}</span>
          </div>
          {result && (result.ok
            ? <p role="status" className="sf-slf-ok" style={OK}>{result.message}</p>
            : <div role="alert" className="sf-slf-err" style={WARN}>{result.message}</div>)}
        </div>
      )}
    </section>
  );
});

export default SessionLinkForm;
