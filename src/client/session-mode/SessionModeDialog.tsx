/**
 * Session mode dialog launched from the native session context menu.
 *
 * Opening performs the explicit owner-click ledger sync (`POST /sessions/sync`) and then only
 * reads (`GET /sessions`, `/agent-links/binding`, `/agent-links/catalog`). It never probes,
 * searches targets, binds or unbinds without another explicit click. All binding guard rules,
 * scope/profile derivation and generation CAS inputs are reused from the cross-end pure module
 * `agent-link/session-link-submit.ts`; returning to local always uses `unbindLink` only.
 * Every user-visible text is >= 15px and the palette is the light SfDialog surface.
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import {
  LINK_EVIDENCE_LABEL,
  LINK_LOCAL_DEVICE,
  LINK_TIER_LABEL,
  LINK_TIER_ORDER,
  bindLink,
  findLinkTargets,
  getLinkBinding,
  getLinkCatalog,
  linkAccountNeedsConfirmation,
  linkAppDisplayName,
  linkBindingStatusView,
  linkEntryForApp,
  linkRecommended,
  linkTierEvidence,
  probeLinkDevice,
  unbindLink,
  type LinkApp,
  type LinkBinding,
  type LinkCatalog,
  type LinkDevice,
  type LinkEntry,
  type LinkMode,
  type LinkTarget,
  type LinkTier,
} from "../agent-link/api.ts";
import {
  buildLinkBindInput,
  evaluateSessionLinkDraft,
  type LinkDraftContext,
  type LinkDraftEvaluation,
  type SessionLinkDraft,
} from "../agent-link/session-link-submit.ts";
import {
  resolveHostSessionForMode,
  sanitizeSessionModeError,
  type ResolvedHostSession,
} from "./resolve.ts";

export interface SessionModeDialogProps {
  readonly hostSessionId: string;
  readonly displayTitle?: string;
  readonly onClose: () => void;
}

type ResolveStatus = "loading" | "ready" | "blank" | "archived" | "missing" | "error";

const MODE_OPTIONS: ReadonlyArray<{
  readonly value: LinkMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "self",
    label: "本机直接处理",
    description: "在这个会话里由本机 DSH 自己干活（解除外部委托绑定）。",
  },
  {
    value: "command",
    label: "下指令让它干",
    description: "你在这里交代任务，委托给选中的 Agent 执行，结果带回来。",
  },
  {
    value: "direct",
    label: "对话直通",
    description: "你在这里输入的话直接发给选中的 Agent，它的回复同步回来。",
  },
];

function modeLabel(mode: LinkMode): string {
  return MODE_OPTIONS.find((item) => item.value === mode)?.label ?? mode;
}

function deviceLabel(device: LinkDevice | null | undefined, deviceId: string): string {
  const raw = device && typeof device.label === "string" ? device.label.trim() : "";
  if (raw) return raw;
  return deviceId === LINK_LOCAL_DEVICE ? "本机" : deviceId;
}

function deviceOptionText(device: LinkDevice): string {
  const base = deviceLabel(device, device.deviceId);
  const offline = device.online === false || device.onlineState === "offline";
  return offline ? `${base}（离线）` : base;
}

function isConflictCode(code: string): boolean {
  return /STALE_BINDING|CONFLICT|GENERATION|409/i.test(typeof code === "string" ? code : "");
}

const SM_CSS = `
.sm-panel.sf-dialog-panel, .sm-panel.sf-dialog-panel * { font-size:15px; box-sizing:border-box; }
.sm-panel.sf-dialog-panel .sf-dialog-head h2 { font-size:20px; line-height:1.35; }
.sm-panel.sf-dialog-panel .sf-dialog-subtitle { font-size:15px; line-height:1.55; }
.sm-panel.sf-dialog-panel .sf-dialog-body { font-size:15px; line-height:1.55; }
.sm-panel.sf-dialog-panel .sf-dialog-close { font-size:15px; }
.sm-panel.sf-dialog-panel .sf-dialog-foot { padding-top:10px; }
.sm-panel.sf-dialog-panel .sf-ui-btn { font-size:15px; line-height:22px; }
.sm-root { display:flex; flex-direction:column; gap:12px; color:var(--sf-ink,#17262f); line-height:1.55; }
.sm-root p { margin:0; }
.sm-card { display:flex; flex-direction:column; gap:10px; padding:12px 14px; border:1px solid var(--sf-border,#dbe4e8); border-radius:12px; background:var(--sf-surface,#ffffff); }
.sm-current { background:var(--sf-surface-subtle,#f4f8fa); border-color:var(--sf-border,#dbe4e8); }
.sm-current-head { display:flex; flex-direction:column; gap:2px; min-width:0; }
.sm-kicker { color:var(--sf-ink-2,#3d4f5b); }
.sm-current-title { font-weight:650; color:var(--sf-ink,#17262f); overflow-wrap:anywhere; }
.sm-current-line { color:var(--sf-ink,#17262f); overflow-wrap:anywhere; }
.sm-current-line.is-warn { color:var(--sf-danger,#ba392e); }
.sm-current-line.is-ok { color:var(--sf-ok,#0f7350); }
.sm-step-title { margin:0; font-weight:650; color:var(--sf-ink,#17262f); }
.sm-field { display:flex; flex-direction:column; gap:5px; min-width:0; }
.sm-label { color:var(--sf-ink-2,#3d4f5b); font-weight:600; }
.sm-select, .sm-input { width:100%; min-width:0; padding:7px 9px; border:1px solid var(--sf-border,#c9ccd4); border-radius:8px; background:var(--sf-surface,#ffffff); color:var(--sf-ink,#17262f); font-size:15px; line-height:22px; }
.sm-select:disabled, .sm-input:disabled { opacity:.58; cursor:not-allowed; }
.sm-row { display:flex; align-items:flex-end; gap:10px; flex-wrap:wrap; }
.sm-grow { flex:1 1 220px; min-width:0; }
.sm-grid-2 { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
.sm-modes { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:10px; }
.sm-mode-card { display:flex; align-items:flex-start; gap:8px; padding:10px; border:1px solid var(--sf-border,#dbe4e8); border-radius:10px; background:var(--sf-surface,#ffffff); cursor:pointer; min-width:0; }
.sm-mode-card.is-checked { border-color:var(--sf-accent,#1f4fd8); background:var(--sf-accent-soft,#e8f0ff); }
.sm-mode-card.is-disabled { opacity:.62; cursor:not-allowed; }
.sm-mode-card input[type="radio"] { width:17px; height:17px; flex:none; margin:3px 0 0; accent-color:var(--sf-accent,#1f4fd8); }
.sm-mode-body { display:flex; flex-direction:column; gap:4px; min-width:0; }
.sm-mode-title { font-weight:650; color:var(--sf-ink,#17262f); }
.sm-mode-desc { color:var(--sf-ink-2,#3d4f5b); line-height:1.5; }
.sm-mode-note { color:var(--sf-danger,#ba392e); line-height:1.45; }
.sm-subsection { display:flex; flex-direction:column; gap:10px; padding-top:10px; border-top:1px solid var(--sf-border,#dbe4e8); }
.sm-check { display:flex; align-items:flex-start; gap:8px; cursor:pointer; }
.sm-check input[type="checkbox"] { width:18px; height:18px; flex:none; margin-top:2px; accent-color:var(--sf-accent,#1f4fd8); }
.sm-hint { color:var(--sf-ink-2,#3d4f5b); overflow-wrap:anywhere; }
.sm-ok-text { color:var(--sf-ok,#0f7350); }
.sm-warn-text { color:var(--sf-danger,#ba392e); overflow-wrap:anywhere; }
.sm-error-text { color:var(--sf-danger,#ba392e); overflow-wrap:anywhere; }
.sm-alert { padding:10px 12px; border-radius:10px; border:1px solid var(--sf-danger-border,#e5b6b0); background:var(--sf-danger-soft,#fbefed); color:var(--sf-danger,#ba392e); overflow-wrap:anywhere; }
.sm-notice { padding:10px 12px; border-radius:10px; border:1px solid var(--sf-accent-border,#9cc3c8); background:var(--sf-accent-soft,#e8f0ff); color:var(--sf-ok,#0f7350); overflow-wrap:anywhere; font-weight:600; }
.sm-foot { display:flex; justify-content:flex-end; align-items:center; gap:10px; flex-wrap:wrap; width:100%; }
.sm-inline-actions { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
@media (max-width: 680px) {
  .sm-modes { grid-template-columns:1fr; }
  .sm-grid-2 { grid-template-columns:1fr; }
}
@media (prefers-reduced-motion:reduce) {
  .sm-panel * { animation:none !important; transition:none !important; }
}
`;

const FOOTER_BTN_STYLE: CSSProperties = { fontSize: 15 };

export function SessionModeDialog(props: SessionModeDialogProps): ReactElement {
  const { hostSessionId, onClose } = props;
  const fallbackTitle = typeof props.displayTitle === "string" ? props.displayTitle.trim() : "";
  const radioGroupName = `sm-mode-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const [resolveStatus, setResolveStatus] = useState<ResolveStatus>("loading");
  const [resolveMessage, setResolveMessage] = useState("");
  const [session, setSession] = useState<ResolvedHostSession | null>(null);

  const [binding, setBinding] = useState<LinkBinding | null>(null);
  const [bindingLoaded, setBindingLoaded] = useState(false);
  const [bindingLoading, setBindingLoading] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);

  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [deviceId, setDeviceId] = useState<string>(LINK_LOCAL_DEVICE);
  const [app, setApp] = useState<LinkApp>("dsh");
  const [mode, setMode] = useState<LinkMode>("self");
  const [tier, setTier] = useState<LinkTier | "">("");
  const [model, setModel] = useState("");
  const [nativeId, setNativeId] = useState<string | null>(null);
  const [targetTitle, setTargetTitle] = useState(fallbackTitle);
  const [keepContext, setKeepContext] = useState(true);
  const [accountConfirmed, setAccountConfirmed] = useState(false);

  const [targetQuery, setTargetQuery] = useState("");
  const [targets, setTargets] = useState<readonly LinkTarget[] | null>(null);
  const [targetsLoaded, setTargetsLoaded] = useState(false);
  const [targetsComplete, setTargetsComplete] = useState(true);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);

  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeNotice, setProbeNotice] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const uid = session?.sessionUid ?? "";
  const titleText = fallbackTitle || session?.title?.trim() || hostSessionId;
  const defaultTargetTitle = fallbackTitle || session?.title?.trim() || "会话";

  const aliveRef = useRef(true);
  const uidRef = useRef(uid);
  const deviceIdRef = useRef(deviceId);
  const appRef = useRef(app);
  const submittingRef = useRef(false);
  const fallbackTitleRef = useRef(fallbackTitle);
  const defaultTitleRef = useRef(defaultTargetTitle);
  const resolveSeqRef = useRef(0);
  const bindingSeqRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const probeSeqRef = useRef(0);
  const targetsSeqRef = useRef(0);
  const saveSeqRef = useRef(0);

  uidRef.current = uid;
  deviceIdRef.current = deviceId;
  appRef.current = app;
  fallbackTitleRef.current = fallbackTitle;
  defaultTitleRef.current = defaultTargetTitle;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      resolveSeqRef.current += 1;
      bindingSeqRef.current += 1;
      catalogSeqRef.current += 1;
      probeSeqRef.current += 1;
      targetsSeqRef.current += 1;
      saveSeqRef.current += 1;
      submittingRef.current = false;
    };
  }, []);

  const applyBindingInit = useCallback((next: LinkBinding | null): void => {
    const baseTitle = defaultTitleRef.current || "会话";
    if (!next) {
      setDeviceId(LINK_LOCAL_DEVICE);
      deviceIdRef.current = LINK_LOCAL_DEVICE;
      setApp("dsh");
      setMode("self");
      setTier("");
      setModel("");
      setNativeId(null);
      setTargetTitle(baseTitle);
      setKeepContext(true);
      setAccountConfirmed(false);
      return;
    }
    const nextDevice = typeof next.deviceId === "string" && next.deviceId.length > 0 ? next.deviceId : LINK_LOCAL_DEVICE;
    setDeviceId(nextDevice);
    deviceIdRef.current = nextDevice;
    setApp(next.app);
    setMode(next.mode === "self" ? "self" : next.mode);
    setTier(next.tier);
    setModel(typeof next.model === "string" ? next.model : "");
    setNativeId(typeof next.nativeId === "string" && next.nativeId.length > 0 ? next.nativeId : null);
    setTargetTitle(typeof next.title === "string" && next.title.trim().length > 0 ? next.title : baseTitle);
    setKeepContext(next.keepContext !== false);
    setAccountConfirmed(false);
  }, []);

  const startResolve = useCallback(async (): Promise<void> => {
    const seq = ++resolveSeqRef.current;
    setResolveStatus("loading");
    setResolveMessage("");
    try {
      const outcome = await resolveHostSessionForMode(hostSessionId);
      if (!aliveRef.current || seq !== resolveSeqRef.current) return;
      if (outcome.kind === "ready") {
        setSession(outcome.session);
        setResolveStatus("ready");
        setResolveMessage("");
        return;
      }
      setSession(null);
      setResolveStatus(outcome.kind);
      setResolveMessage(outcome.message);
    } catch {
      if (!aliveRef.current || seq !== resolveSeqRef.current) return;
      setSession(null);
      setResolveStatus("error");
      setResolveMessage("读取会话台账失败，请稍后重试");
    }
  }, [hostSessionId]);

  // Reset everything when the target host session changes, then resolve its ledger identity.
  useEffect(() => {
    resolveSeqRef.current += 1;
    bindingSeqRef.current += 1;
    catalogSeqRef.current += 1;
    probeSeqRef.current += 1;
    targetsSeqRef.current += 1;
    saveSeqRef.current += 1;
    submittingRef.current = false;
    setSubmitting(false);
    setSession(null);
    setResolveStatus("loading");
    setResolveMessage("");
    setBinding(null);
    setBindingLoaded(false);
    setBindingError(null);
    setBindingLoading(false);
    setCatalog(null);
    setCatalogLoaded(false);
    setCatalogError(null);
    setCatalogLoading(false);
    setDeviceId(LINK_LOCAL_DEVICE);
    deviceIdRef.current = LINK_LOCAL_DEVICE;
    setApp("dsh");
    setMode("self");
    setTier("");
    setModel("");
    setNativeId(null);
    setTargetTitle(fallbackTitle);
    setKeepContext(true);
    setAccountConfirmed(false);
    setTargetQuery("");
    setTargets(null);
    setTargetsLoaded(false);
    setTargetsComplete(true);
    setTargetsLoading(false);
    setTargetsError(null);
    setProbeBusy(false);
    setProbeError(null);
    setProbeNotice(null);
    setSaveError(null);
    setSaveNotice(null);
    void startResolve();
  }, [startResolve, fallbackTitle]);

  // Once the ledger identity exists, read the current binding and the device catalog (GET only).
  useEffect(() => {
    if (!uid) return;
    const bindingSeq = ++bindingSeqRef.current;
    const catalogSeq = ++catalogSeqRef.current;
    setBindingLoading(true);
    setBindingError(null);
    setBindingLoaded(false);
    setCatalogLoading(true);
    setCatalogError(null);
    setCatalogLoaded(false);
    setBinding(null);
    setCatalog(null);
    void (async () => {
      let freshBinding: LinkBinding | null = null;
      let bindingOk = false;
      let bindingFailure: string | null = null;
      try {
        const res = await getLinkBinding(uid);
        if (!aliveRef.current || bindingSeq !== bindingSeqRef.current || uidRef.current !== uid) return;
        if (res.ok) {
          freshBinding = res.data?.binding ?? null;
          bindingOk = true;
        } else {
          bindingFailure = sanitizeSessionModeError(res.message, "读取当前绑定失败，请稍后重试");
        }
      } catch {
        bindingFailure = "读取当前绑定失败，请稍后重试";
      }
      if (!aliveRef.current || bindingSeq !== bindingSeqRef.current || uidRef.current !== uid) return;
      setBindingLoading(false);
      setBindingLoaded(true);
      if (bindingOk) {
        setBinding(freshBinding);
        setBindingError(null);
        applyBindingInit(freshBinding);
      } else {
        setBinding(null);
        setBindingError(bindingFailure ?? "读取当前绑定失败，请稍后重试");
        applyBindingInit(null);
      }
      const targetDevice = freshBinding?.deviceId ?? LINK_LOCAL_DEVICE;
      deviceIdRef.current = targetDevice;
      if (bindingSeq !== bindingSeqRef.current || uidRef.current !== uid) return;
      try {
        const res = await getLinkCatalog({ deviceId: targetDevice, sessionUid: uid });
        if (!aliveRef.current || catalogSeq !== catalogSeqRef.current || uidRef.current !== uid) return;
        setCatalogLoading(false);
        if (!res.ok) {
          setCatalogError(sanitizeSessionModeError(res.message, "读取设备应用失败，请稍后重试"));
          setCatalogLoaded(false);
          return;
        }
        if (!res.data || !Array.isArray(res.data.entries)) {
          setCatalogError("返回的设备应用列表格式无效");
          setCatalogLoaded(false);
          return;
        }
        setCatalog(res.data);
        setCatalogLoaded(true);
        setCatalogError(null);
      } catch {
        if (!aliveRef.current || catalogSeq !== catalogSeqRef.current || uidRef.current !== uid) return;
        setCatalogLoading(false);
        setCatalogError("读取设备应用失败，请稍后重试");
        setCatalogLoaded(false);
      }
    })();
  }, [uid, applyBindingInit]);

  // Keep the selected Agent valid for the newly read device catalog.
  useEffect(() => {
    if (!catalogLoaded || !catalog) return;
    const entries = Array.isArray(catalog.entries) ? catalog.entries : [];
    if (entries.length === 0) return;
    if (linkEntryForApp(entries, app)) return;
    const fallback = linkEntryForApp(entries, "dsh") ? "dsh" : entries[0]!.app;
    setApp(fallback);
    setTier("");
    setModel("");
    setNativeId(null);
    setAccountConfirmed(false);
  }, [app, catalog, catalogLoaded]);

  // Resolve the default tier from trusted evidence only; never silently downgrade.
  useEffect(() => {
    if (!catalogLoaded || !catalog) return;
    const entry = linkEntryForApp(catalog.entries, app);
    if (tier && linkTierEvidence(entry, tier) === "available") return;
    const bindingTier = binding && binding.app === app && binding.deviceId === deviceId ? binding.tier : null;
    const nextTier = bindingTier && linkTierEvidence(entry, bindingTier) === "available"
      ? bindingTier
      : linkRecommended(entry).tier ?? "";
    if (nextTier !== tier) setTier(nextTier);
  }, [binding, catalog, catalogLoaded, deviceId, app, tier]);

  useEffect(() => {
    if (!model || !catalogLoaded || !catalog) return;
    const entry = linkEntryForApp(catalog.entries, app);
    const models = Array.isArray(entry?.capabilities?.models) ? entry.capabilities.models : [];
    if (!models.includes(model)) setModel("");
  }, [app, catalog, catalogLoaded, model]);

  const changeDevice = (nextDevice: string): void => {
    if (submitting || bindingLoading || !nextDevice || nextDevice === deviceId) return;
    setDeviceId(nextDevice);
    deviceIdRef.current = nextDevice;
    setCatalog(null);
    setCatalogLoaded(false);
    setCatalogError(null);
    setTier("");
    setModel("");
    setNativeId(null);
    setAccountConfirmed(false);
    setTargets(null);
    setTargetsLoaded(false);
    setTargetsComplete(true);
    setTargetsError(null);
    setTargetQuery("");
    setProbeError(null);
    setProbeNotice(null);
    setSaveError(null);
    setSaveNotice(null);
    const currentUid = uidRef.current;
    if (!currentUid) return;
    const seq = ++catalogSeqRef.current;
    setCatalogLoading(true);
    void (async () => {
      try {
        const res = await getLinkCatalog({ deviceId: nextDevice, sessionUid: currentUid });
        if (!aliveRef.current || seq !== catalogSeqRef.current || uidRef.current !== currentUid) return;
        setCatalogLoading(false);
        if (!res.ok) {
          setCatalogError(sanitizeSessionModeError(res.message, "读取设备应用失败，请稍后重试"));
          setCatalogLoaded(false);
          return;
        }
        if (!res.data || !Array.isArray(res.data.entries)) {
          setCatalogError("返回的设备应用列表格式无效");
          setCatalogLoaded(false);
          return;
        }
        setCatalog(res.data);
        setCatalogLoaded(true);
        setCatalogError(null);
      } catch {
        if (!aliveRef.current || seq !== catalogSeqRef.current || uidRef.current !== currentUid) return;
        setCatalogLoading(false);
        setCatalogError("读取设备应用失败，请稍后重试");
        setCatalogLoaded(false);
      }
    })();
  };

  const changeApp = (nextApp: LinkApp): void => {
    if (submitting || bindingLoading || !nextApp || nextApp === app) return;
    setApp(nextApp);
    setTier("");
    setModel("");
    setNativeId(null);
    setAccountConfirmed(false);
    setTargets(null);
    setTargetsLoaded(false);
    setTargetsComplete(true);
    setTargetsError(null);
    setTargetQuery("");
    setSaveError(null);
    setSaveNotice(null);
    setTargetTitle(defaultTitleRef.current || "会话");
  };

  const changeMode = (nextMode: LinkMode): void => {
    if (submitting) return;
    if (nextMode === "command" && catalog?.commandReady !== true) return;
    if (nextMode === "direct" && catalog?.directReady !== true) return;
    setMode(nextMode);
    setSaveError(null);
    setSaveNotice(null);
  };

  const handleSelectTarget = (value: string): void => {
    if (value === "") {
      setNativeId(null);
      return;
    }
    const found = (targets ?? []).find((target) => target.nativeId === value) ?? null;
    setNativeId(value);
    if (found && typeof found.title === "string" && found.title.trim().length > 0) setTargetTitle(found.title);
  };

  const handleFindTargets = async (): Promise<void> => {
    const currentUid = uidRef.current;
    if (!currentUid || submitting || targetsLoading) return;
    const forDevice = deviceId;
    const forApp = app;
    const seq = ++targetsSeqRef.current;
    setTargetsLoading(true);
    setTargetsError(null);
    setTargets(null);
    setTargetsLoaded(false);
    try {
      const res = await findLinkTargets({
        sessionUid: currentUid,
        deviceId: forDevice,
        app: forApp,
        query: targetQuery.trim(),
      });
      if (
        !aliveRef.current
        || seq !== targetsSeqRef.current
        || uidRef.current !== currentUid
        || deviceIdRef.current !== forDevice
        || appRef.current !== forApp
      ) return;
      setTargetsLoading(false);
      if (!res.ok) {
        setTargetsError(sanitizeSessionModeError(res.message, "读取可选目标失败，请稍后重试"));
        return;
      }
      const list = Array.isArray(res.data?.targets) ? res.data.targets : [];
      setTargets(list);
      setTargetsLoaded(true);
      setTargetsComplete(res.data?.complete !== false);
    } catch {
      if (
        !aliveRef.current
        || seq !== targetsSeqRef.current
        || uidRef.current !== currentUid
        || deviceIdRef.current !== forDevice
        || appRef.current !== forApp
      ) return;
      setTargetsLoading(false);
      setTargetsError("读取可选目标失败，请稍后重试");
    }
  };

  const handleProbe = async (): Promise<void> => {
    const currentUid = uidRef.current;
    if (!currentUid || submitting || probeBusy) return;
    const forDevice = deviceId;
    const seq = ++probeSeqRef.current;
    setProbeBusy(true);
    setProbeError(null);
    setProbeNotice(null);
    setSaveError(null);
    setSaveNotice(null);
    try {
      const res = await probeLinkDevice({ deviceId: forDevice, sessionUid: currentUid });
      if (
        !aliveRef.current
        || seq !== probeSeqRef.current
        || uidRef.current !== currentUid
        || deviceIdRef.current !== forDevice
      ) return;
      setProbeBusy(false);
      if (!res.ok) {
        setProbeError(sanitizeSessionModeError(res.message, "探测设备应用失败，请稍后重试"));
        return;
      }
      if (!res.data || !Array.isArray(res.data.entries)) {
        setProbeError("探测返回的设备应用列表格式无效");
        return;
      }
      // The explicit probe is the newest server evidence; discard any older catalog GET.
      catalogSeqRef.current += 1;
      setCatalogLoading(false);
      setCatalog(res.data);
      setCatalogLoaded(true);
      setCatalogError(null);
      setProbeNotice(
        res.data.entries.length > 0
          ? `探测完成：发现 ${res.data.entries.length} 个应用`
          : "探测完成，但暂未发现可用 Agent 应用",
      );
    } catch {
      if (
        !aliveRef.current
        || seq !== probeSeqRef.current
        || uidRef.current !== currentUid
        || deviceIdRef.current !== forDevice
      ) return;
      setProbeBusy(false);
      setProbeError("探测设备应用失败，请稍后重试");
    }
  };

  const selectedEntry: LinkEntry | null = catalog ? linkEntryForApp(catalog.entries, app) : null;
  const modelOptions: readonly string[] = Array.isArray(selectedEntry?.capabilities?.models)
    ? selectedEntry.capabilities.models
    : [];
  const commandReady = catalog?.commandReady === true;
  const directReady = catalog?.directReady === true;

  const draft: SessionLinkDraft = {
    deviceId,
    app,
    linkMode: mode,
    tier,
    model,
    targetMode: nativeId ? "existing" : "new",
    nativeId,
    targetTitle,
    keepContext,
    accountConfirmed,
  };
  const draftContext: LinkDraftContext = {
    catalog,
    catalogLoaded,
    binding,
    bindingLoaded,
    bindingError: bindingError !== null,
    bindingLoading,
    targetOptions: targets,
  };
  const evaluation: LinkDraftEvaluation = resolveStatus === "ready" && session
    ? evaluateSessionLinkDraft(draft, draftContext)
    : { ok: false, reason: null, effectiveLinkMode: mode, isNoop: false, resolvedTier: tier };
  const canSave = resolveStatus === "ready" && session !== null && evaluation.ok && !submitting;

  const handleWriteFailure = async (
    result: { readonly message: string; readonly code: string },
    currentUid: string,
    forDevice: string,
  ): Promise<void> => {
    if (isConflictCode(result.code)) {
      setSaveError("这个会话的设置已在别处更新，已为你刷新到最新状态，请确认后再保存。");
      try {
        const [bindingRes, catalogRes] = await Promise.all([
          getLinkBinding(currentUid),
          getLinkCatalog({ deviceId: forDevice, sessionUid: currentUid }),
        ]);
        if (!aliveRef.current || uidRef.current !== currentUid) return;
        if (bindingRes.ok) {
          setBinding(bindingRes.data?.binding ?? null);
          setBindingLoaded(true);
          setBindingError(null);
        }
        if (catalogRes.ok && catalogRes.data && Array.isArray(catalogRes.data.entries)) {
          catalogSeqRef.current += 1;
          setCatalogLoading(false);
          setCatalog(catalogRes.data);
          setCatalogLoaded(true);
          setCatalogError(null);
        }
      } catch {
        /* refresh is best-effort; the alert still tells the user to review before saving again */
      }
      return;
    }
    setSaveError(sanitizeSessionModeError(result.message, "保存失败，请稍后重试"));
  };

  const handleSave = async (): Promise<void> => {
    const currentUid = uidRef.current;
    if (!currentUid || submittingRef.current || resolveStatus !== "ready" || !session) return;
    if (!evaluation.ok) return;
    submittingRef.current = true;
    const savingSeq = ++saveSeqRef.current;
    setSubmitting(true);
    setSaveError(null);
    setSaveNotice(null);
    const savedDraft = draft;
    try {
      // Always re-read the latest binding before writing; the generation is the CAS fence.
      const latestRes = await getLinkBinding(currentUid);
      if (!aliveRef.current || savingSeq !== saveSeqRef.current || uidRef.current !== currentUid) return;
      if (!latestRes.ok) {
        submittingRef.current = false;
        setSubmitting(false);
        setSaveError(`无法读取最新绑定状态：${sanitizeSessionModeError(latestRes.message, "请稍后重试")}`);
        return;
      }
      const freshBinding = latestRes.data?.binding ?? null;
      setBinding(freshBinding);
      setBindingLoaded(true);
      setBindingError(null);
      const ctx: LinkDraftContext = {
        catalog,
        catalogLoaded,
        binding: freshBinding,
        bindingLoaded: true,
        bindingError: false,
        bindingLoading: false,
        targetOptions: targets,
      };
      const ev = evaluateSessionLinkDraft(savedDraft, ctx);
      if (!ev.ok) {
        submittingRef.current = false;
        setSubmitting(false);
        setSaveError(sanitizeSessionModeError(ev.reason, "当前设置无法保存"));
        return;
      }
      if (ev.isNoop) {
        submittingRef.current = false;
        setSubmitting(false);
        setSaveNotice(ev.unchangedBinding === true ? "当前模式已是该配置，无需重复保存" : "当前已是本机处理，无需更改");
        return;
      }
      if (ev.effectiveLinkMode === "self") {
        if (!freshBinding) {
          submittingRef.current = false;
          setSubmitting(false);
          setSaveNotice("当前已是本机处理，无需更改");
          return;
        }
        // Returning to local is an explicit unbind; never clearLink, never bind(mode=self).
        const res = await unbindLink({ sessionUid: currentUid, expectedGeneration: freshBinding.generation });
        if (!aliveRef.current || savingSeq !== saveSeqRef.current || uidRef.current !== currentUid) return;
        if (!res.ok) {
          submittingRef.current = false;
          setSubmitting(false);
          await handleWriteFailure(res, currentUid, deviceIdRef.current);
          return;
        }
        setBinding(res.data?.binding ?? null);
        setBindingLoaded(true);
        setBindingError(null);
        setAccountConfirmed(false);
        submittingRef.current = false;
        setSubmitting(false);
        setSaveNotice("已切回本机处理");
        return;
      }
      let input;
      try {
        input = buildLinkBindInput(currentUid, savedDraft, ctx, ev);
      } catch (error) {
        submittingRef.current = false;
        setSubmitting(false);
        setSaveError(sanitizeSessionModeError(error instanceof Error ? error.message : "", "当前设置无法保存"));
        return;
      }
      const res = await bindLink(input);
      if (!aliveRef.current || savingSeq !== saveSeqRef.current || uidRef.current !== currentUid) return;
      if (!res.ok) {
        submittingRef.current = false;
        setSubmitting(false);
        await handleWriteFailure(res, currentUid, input.deviceId);
        return;
      }
      const saved = res.data?.binding ?? null;
      setBinding(saved);
      setBindingLoaded(true);
      setBindingError(null);
      if (saved) {
        setMode(saved.mode === "self" ? "self" : saved.mode);
        setTier(saved.tier);
        setModel(typeof saved.model === "string" ? saved.model : "");
        setNativeId(typeof saved.nativeId === "string" && saved.nativeId.length > 0 ? saved.nativeId : null);
        setKeepContext(saved.keepContext !== false);
        setTargetTitle(saved.title || defaultTitleRef.current || "会话");
      }
      setAccountConfirmed(false);
      submittingRef.current = false;
      setSubmitting(false);
      setSaveNotice(saved ? `会话模式已保存（代次 ${saved.generation}）` : "会话模式已保存");
    } catch (error) {
      if (!aliveRef.current || savingSeq !== saveSeqRef.current) return;
      submittingRef.current = false;
      setSubmitting(false);
      setSaveError(sanitizeSessionModeError(error instanceof Error ? error.message : "", "保存失败，请稍后重试"));
    }
  };

  const deviceList: readonly LinkDevice[] = Array.isArray(catalog?.devices) ? catalog.devices : [];
  const deviceOptions: readonly LinkDevice[] = deviceList.some((device) => device.deviceId === deviceId)
    ? deviceList
    : [{ deviceId, label: deviceId === LINK_LOCAL_DEVICE ? "本机" : deviceId, online: true }, ...deviceList];
  const entries: readonly LinkEntry[] = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const appOptions: Array<{ readonly app: LinkApp; readonly label: string }> = [];
  const seenApps = new Set<LinkApp>();
  for (const entry of entries) {
    if (!entry || typeof entry.app !== "string" || seenApps.has(entry.app)) continue;
    seenApps.add(entry.app);
    appOptions.push({
      app: entry.app,
      label: `${linkAppDisplayName(entry.app)}（${entry.scope ? "已核验" : "未核验"}）`,
    });
  }
  if (appOptions.length > 0 && !seenApps.has(app)) {
    appOptions.unshift({ app, label: `${linkAppDisplayName(app)}（当前选择）` });
  }

  const currentDevice = deviceList.find((device) => device.deviceId === binding?.deviceId) ?? null;
  const currentDeviceOffline = currentDevice
    ? currentDevice.online === false || currentDevice.onlineState === "offline"
    : false;
  let currentLine: string;
  let currentTone: "ok" | "warn" | "plain" = "plain";
  if (resolveStatus === "loading") {
    currentLine = "正在读取当前会话状态…";
  } else if (resolveStatus !== "ready") {
    currentLine = "当前不可设置会话模式";
    currentTone = "warn";
  } else if (bindingLoading || !bindingLoaded) {
    currentLine = "正在读取当前会话状态…";
  } else if (bindingError) {
    currentLine = `读取当前绑定失败：${bindingError}`;
    currentTone = "warn";
  } else if (!binding) {
    currentLine = "当前：本机会话直接处理（未绑定外部 Agent）";
  } else {
    const statusView = linkBindingStatusView(binding.status, binding.app);
    const statusText = statusView?.text ?? binding.status;
    currentLine = `当前：${linkAppDisplayName(binding.app)} · ${deviceLabel(currentDevice, binding.deviceId)} · ${modeLabel(binding.mode)} · ${statusText}${currentDeviceOffline ? "（设备当前离线）" : ""}`;
    currentTone = statusView?.tone === "warn" || currentDeviceOffline ? "warn" : "ok";
  }

  const footer: ReactNode = (
    <div className="sm-foot">
      <SfButton
        variant="secondary"
        data-testid="sm-cancel"
        style={FOOTER_BTN_STYLE}
        disabled={submitting}
        onClick={onClose}
      >
        取消
      </SfButton>
      <SfButton
        variant="primary"
        data-testid="sm-save"
        style={FOOTER_BTN_STYLE}
        loading={submitting}
        disabled={!canSave}
        onClick={() => { void handleSave(); }}
      >
        保存会话模式
      </SfButton>
    </div>
  );

  const blockReason = resolveStatus === "ready" && !evaluation.ok ? evaluation.reason : null;

  return (
    <SfDialog
      open
      theme="light"
      panelClassName="sm-panel"
      title="会话模式"
      description="选择这个会话在哪台设备、由哪个 Agent，以什么方式干活。"
      width={760}
      onClose={onClose}
      footer={footer}
      data-testid="session-mode-dialog"
    >
      <style>{SM_CSS}</style>
      <div className="sm-root" data-testid="sm-root">
        <section className="sm-card sm-current" data-testid="sm-current" aria-label="当前状态">
          <div className="sm-current-head">
            <span className="sm-kicker">当前会话</span>
            <strong className="sm-current-title" data-testid="sm-current-title">{titleText}</strong>
          </div>
          <p
            className={`sm-current-line${currentTone === "warn" ? " is-warn" : currentTone === "ok" ? " is-ok" : ""}`}
            data-testid="sm-current-status"
          >
            {currentLine}
          </p>
        </section>

        {resolveStatus !== "ready" || !session ? (
          <section className="sm-card" data-testid="sm-resolve-state">
            {resolveStatus === "loading" ? (
              <p className="sm-hint">正在读取会话台账…</p>
            ) : (
              <>
                <p className={resolveStatus === "error" ? "sm-error-text" : "sm-warn-text"} data-testid="sm-resolve-message">
                  {resolveMessage}
                </p>
                {resolveStatus === "missing" || resolveStatus === "error" ? (
                  <div className="sm-inline-actions">
                    <SfButton variant="secondary" data-testid="sm-retry" style={FOOTER_BTN_STYLE} onClick={() => { void startResolve(); }}>
                      重试读取
                    </SfButton>
                  </div>
                ) : null}
              </>
            )}
          </section>
        ) : (
          <>
            <section className="sm-card" aria-label="目标设备">
              <h3 className="sm-step-title">第 1 步 · 在哪台设备</h3>
              <label className="sm-field">
                <span className="sm-label">目标设备</span>
                <select
                  aria-label="目标设备"
                  data-testid="sm-device"
                  className="sm-select"
                  value={deviceId}
                  disabled={submitting || bindingLoading}
                  onChange={(event) => changeDevice(event.target.value)}
                >
                  {deviceOptions.map((device) => (
                    <option key={device.deviceId} value={device.deviceId}>
                      {deviceOptionText(device)}
                    </option>
                  ))}
                </select>
              </label>
              {catalogLoading ? <p className="sm-hint">正在读取设备列表…</p> : null}
              {catalogError ? (
                <p className="sm-error-text" data-testid="sm-catalog-error">{`读取设备应用失败：${catalogError}`}</p>
              ) : null}
            </section>

            <section className="sm-card" aria-label="执行 Agent">
              <h3 className="sm-step-title">第 2 步 · 用哪个 Agent</h3>
              <div className="sm-row">
                {appOptions.length > 0 ? (
                  <label className="sm-field sm-grow">
                    <span className="sm-label">执行 Agent</span>
                    <select
                      aria-label="执行 Agent"
                      data-testid="sm-app"
                      className="sm-select"
                      value={app}
                      disabled={submitting || bindingLoading || catalogLoading}
                      onChange={(event) => changeApp(event.target.value as LinkApp)}
                    >
                      {appOptions.map((option) => (
                        <option key={option.app} value={option.app}>{option.label}</option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <p className="sm-hint sm-grow" data-testid="sm-agent-empty">
                    {catalogLoading ? "正在读取设备上的 Agent 应用…" : "暂未在该设备发现可用 Agent 应用"}
                  </p>
                )}
                <SfButton
                  variant="secondary"
                  data-testid="sm-probe"
                  style={FOOTER_BTN_STYLE}
                  loading={probeBusy}
                  disabled={submitting || probeBusy || catalogLoading || bindingLoading}
                  onClick={() => { void handleProbe(); }}
                >
                  {probeBusy ? "正在探测…" : "探测此设备应用"}
                </SfButton>
              </div>
              {selectedEntry ? (
                selectedEntry.scope ? (
                  <p className="sm-ok-text">程序/配置域：已核验</p>
                ) : (
                  <p className="sm-warn-text">程序/配置域：未核验，保存前请先点击「探测此设备应用」。</p>
                )
              ) : null}
              {probeNotice ? <p className="sm-hint" data-testid="sm-probe-notice">{probeNotice}</p> : null}
              {probeError ? <p className="sm-error-text" data-testid="sm-probe-error">{`探测失败：${probeError}`}</p> : null}
            </section>

            <section className="sm-card" aria-label="协作模式">
              <h3 className="sm-step-title">第 3 步 · 怎么协作</h3>
              <div role="radiogroup" aria-label="协作模式" data-testid="sm-mode" className="sm-modes">
                {MODE_OPTIONS.map((item) => {
                  const disabled = submitting
                    || (item.value === "command" && !commandReady)
                    || (item.value === "direct" && !directReady);
                  const checked = mode === item.value;
                  return (
                    <label
                      key={item.value}
                      className={`sm-mode-card${checked ? " is-checked" : ""}${disabled ? " is-disabled" : ""}`}
                      data-testid={`sm-mode-${item.value}`}
                    >
                      <input
                        type="radio"
                        name={radioGroupName}
                        value={item.value}
                        checked={checked}
                        disabled={disabled}
                        onChange={() => changeMode(item.value)}
                      />
                      <span className="sm-mode-body">
                        <span className="sm-mode-title">{item.label}</span>
                        <span className="sm-mode-desc">{item.description}</span>
                        {item.value === "command" && !commandReady ? (
                          <span className="sm-mode-note">
                            {catalogLoading || !catalogLoaded ? "正在核验指挥投递通道…" : "指挥投递通道未就绪，暂不可选择。"}
                          </span>
                        ) : null}
                        {item.value === "direct" && !directReady ? (
                          <span className="sm-mode-note">
                            {catalogLoading || !catalogLoaded ? "正在核验对话直通通道…" : "对话直通通道未就绪，暂不可选择。"}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
              <label className="sm-check">
                <input
                  type="checkbox"
                  data-testid="sm-keep-context"
                  checked={keepContext}
                  disabled={submitting}
                  onChange={(event) => setKeepContext(event.target.checked)}
                />
                <span>保留对话上下文</span>
              </label>
              {mode === "self" ? (
                <p className="sm-hint">
                  切回本机处理会解除外部委托绑定，之后你在这里发的消息恢复由本机会话直接处理。
                </p>
              ) : null}

              {mode !== "self" ? (
                <div className="sm-subsection" data-testid="sm-external">
                  {linkAccountNeedsConfirmation(app) ? (
                    <>
                      <label className="sm-check">
                        <input
                          type="checkbox"
                          data-testid="sm-account-confirm"
                          checked={accountConfirmed}
                          disabled={submitting}
                          onChange={(event) => setAccountConfirmed(event.target.checked)}
                        />
                        <span>{`我已在 ${linkAppDisplayName(app)} 核对当前登录账号与目标会话归属`}</span>
                      </label>
                      <p className="sm-hint">
                        官方账号未核：请先在目标应用确认当前登录账号与目标会话归属，SuperFish 不能自动检测同目录换号。
                      </p>
                    </>
                  ) : null}

                  <div className="sm-grid-2">
                    <label className="sm-field">
                      <span className="sm-label">执行档位</span>
                      <select
                        aria-label="执行档位"
                        data-testid="sm-tier"
                        className="sm-select"
                        value={tier}
                        disabled={submitting}
                        onChange={(event) => setTier(event.target.value as LinkTier | "")}
                      >
                        {tier === "" ? <option value="">请选择已验证可用的档位</option> : null}
                        {LINK_TIER_ORDER.map((item) => {
                          const evidence = linkTierEvidence(selectedEntry, item);
                          const available = evidence === "available";
                          return (
                            <option key={item} value={item} disabled={!available}>
                              {`${LINK_TIER_LABEL[item]}（${available ? "可用" : LINK_EVIDENCE_LABEL[evidence]}）`}
                            </option>
                          );
                        })}
                      </select>
                    </label>
                    {modelOptions.length > 0 ? (
                      <label className="sm-field">
                        <span className="sm-label">目标模型（可选）</span>
                        <select
                          aria-label="目标模型"
                          data-testid="sm-model"
                          className="sm-select"
                          value={model}
                          disabled={submitting}
                          onChange={(event) => setModel(event.target.value)}
                        >
                          <option value="">由目标应用决定</option>
                          {modelOptions.map((item) => (
                            <option key={item} value={item}>{item}</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>

                  <div className="sm-field">
                    <span className="sm-label">目标外部会话</span>
                    <div className="sm-row">
                      <input
                        type="text"
                        aria-label="目标会话搜索关键词"
                        data-testid="sm-target-query"
                        className="sm-input sm-grow"
                        value={targetQuery}
                        placeholder="可选：输入关键词搜索已有目标"
                        disabled={submitting || targetsLoading}
                        onChange={(event) => setTargetQuery(event.target.value)}
                      />
                      <SfButton
                        variant="secondary"
                        data-testid="sm-find-targets"
                        style={FOOTER_BTN_STYLE}
                        loading={targetsLoading}
                        disabled={submitting || targetsLoading || !uid}
                        onClick={() => { void handleFindTargets(); }}
                      >
                        选择已有目标
                      </SfButton>
                    </div>
                    <select
                      aria-label="已有目标会话"
                      data-testid="sm-target-native"
                      className="sm-select"
                      value={nativeId ?? ""}
                      disabled={submitting}
                      onChange={(event) => handleSelectTarget(event.target.value)}
                    >
                      <option value="">自动接续或按后端默认处理</option>
                      {nativeId && !(targets ?? []).some((target) => target.nativeId === nativeId) ? (
                        <option value={nativeId}>{`当前目标：${targetTitle || nativeId}`}</option>
                      ) : null}
                      {(targets ?? []).map((target) => (
                        <option key={target.nativeId} value={target.nativeId}>
                          {target.title || target.nativeId}
                        </option>
                      ))}
                    </select>
                    {targetsLoading ? <p className="sm-hint">正在读取可选目标…</p> : null}
                    {targetsError ? (
                      <p className="sm-error-text" data-testid="sm-targets-error">{`读取可选目标失败：${targetsError}`}</p>
                    ) : null}
                    {targetsLoaded && !targetsLoading && (targets?.length ?? 0) === 0 ? (
                      <p className="sm-hint">没有找到可选目标。</p>
                    ) : null}
                    {targetsLoaded && !targetsComplete ? (
                      <p className="sm-hint">可选目标列表不完整，仅显示已返回的部分。</p>
                    ) : null}
                  </div>

                  <label className="sm-field">
                    <span className="sm-label">目标会话标题</span>
                    <input
                      type="text"
                      aria-label="目标会话标题"
                      data-testid="sm-target-title"
                      className="sm-input"
                      value={targetTitle}
                      disabled={submitting}
                      onChange={(event) => setTargetTitle(event.target.value)}
                    />
                  </label>
                </div>
              ) : null}
            </section>

            {blockReason ? (
              <p className="sm-hint" data-testid="sm-block-reason">{blockReason}</p>
            ) : null}
          </>
        )}

        {saveError ? (
          <div role="alert" className="sm-alert" data-testid="sm-save-error">{saveError}</div>
        ) : null}
        {saveNotice ? (
          <div role="status" className="sm-notice" data-testid="sm-save-notice">{saveNotice}</div>
        ) : null}
      </div>
    </SfDialog>
  );
}
