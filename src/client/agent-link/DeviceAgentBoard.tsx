/**
 * 设置 → 设备与 Agent 新看板。
 *
 * 打开（或 isActive 变为 true）只发 GET：catalog、/stations、/sessions 与运行环境 state。
 * 任何 POST（探测、配对提示词、会话桥接指令/状态）都只由用户显式点击触发；绝不自动复制、不自动轮询。
 * 设备在线证据只按真实状态展示：online → 在线，offline → 离线，unverified → 待确认，绝不把未知说成在线。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  getLinkCatalog,
  linkAccountAssurance,
  linkAppDisplayName,
  linkCapabilityNotes,
  linkEntryForApp,
  linkTierGuidance,
  LINK_TIER_LABEL,
  probeLinkDevice,
  probeSessionBridge,
  requestSessionBridgeGuide,
  requestWorkbuddyPairing,
  type LinkApp,
  type LinkCatalog,
  type LinkEntry,
  type LinkSessionBridgeGuide,
  type LinkSessionBridgeState,
  type LinkWorkbuddyPairing,
} from "./api.ts";
import { fetchSuperfish, jsonRequestInit, type SessionDto, type StationDto } from "../api.ts";
import { DeviceConfigDialog } from "./DeviceConfigDialog.tsx";
import {
  boardAgentStatus,
  buildBoardDevices,
  classifyBoardAgents,
  classifyWorkbuddyBoardState,
  pickAnchorSessionUid,
  type AgentBadgeInfo,
  type BoardAgentItem,
  type WorkbuddyBoardState,
} from "./device-board-model.ts";
import { w3StorageApi, type W3EnvironmentProbe, type W3RuntimeState } from "../pages/settings/w3-storage/api.ts";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfPlusIcon, SfRefreshIcon } from "../components/ui/icons.ts";

export interface DeviceAgentBoardProps {
  isActive?: boolean;
  onOpenSession?: (hostSessionId: string) => void;
  /** 只读跳转：权限证据与全局「权限与审计」分区，不提供按设备授权开关。 */
  onOpenSecurity?: () => void;
}

const F15: CSSProperties = { fontSize: 15 };
const F16: CSSProperties = { fontSize: 16 };
const HINT: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ink-2, #5b6070)" };
const WARN: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-danger, #b42318)" };
const OK: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ok, #0f7350)" };
const MUTED = "var(--sf-ink-2)";
const BORDER = "var(--sf-border)";
const BTN: CSSProperties = {
  fontSize: 15,
  padding: "6px 12px",
  border: "1px solid var(--sf-border-strong, var(--sf-border))",
  borderRadius: 8,
  background: "var(--sf-surface)",
  color: "var(--sf-ink)",
  cursor: "pointer",
};
const PRIMARY: CSSProperties = {
  ...BTN,
  border: "1px solid var(--sf-btn-primary-bg)",
  background: "var(--sf-btn-primary-bg)",
  color: "var(--sf-btn-primary-fg)",
  fontWeight: 600,
};
const CARD: CSSProperties = {
  border: `1px solid ${BORDER}`,
  borderRadius: 12,
  padding: 12,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  background: "var(--sf-surface)",
  minWidth: 0,
};
const FIELD: CSSProperties = { display: "flex", flexDirection: "column", gap: 4, minWidth: 0, fontSize: 15 };
const ROW: CSSProperties = { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" };
const PRE: CSSProperties = {
  fontSize: 15,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  margin: 0,
  padding: 8,
  border: `1px solid ${BORDER}`,
  borderRadius: 8,
  background: "var(--sf-surface-subtle)",
  maxHeight: 130,
  overflow: "auto",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
};
const SUMMARY: CSSProperties = { fontSize: 15, fontWeight: 600, cursor: "pointer" };

const BOARD_CSS = `
.sf-dab-root { display:flex; flex-direction:column; gap:14px; min-width:0; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink); }
.sf-dab-root .sf-dab-space-layout { display:grid; grid-template-columns:minmax(208px, 240px) minmax(0, 1fr); gap:14px; align-items:start; }
.sf-dab-root .sf-dab-space-main { display:flex; flex-direction:column; gap:12px; min-width:0; }
.sf-dab-root .sf-dab-spaces { display:flex; flex-direction:column; gap:10px; min-width:0; padding:12px; border:1px solid var(--sf-border); border-radius:var(--sf-r-panel, 12px); background:var(--sf-surface); }
.sf-dab-root .sf-dab-spaces-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-2); }
.sf-dab-root .sf-dab-spaces-head strong { font-size:var(--sf-font-title, 18px); color:var(--sf-ink); }
.sf-dab-root .sf-dab-space-list { display:flex; flex-direction:column; gap:6px; min-width:0; }
.sf-dab-root .sf-dab-space { display:grid; grid-template-columns:10px minmax(0, 1fr); column-gap:8px; row-gap:2px; align-items:center; width:100%; padding:9px 10px; text-align:left; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); color:var(--sf-ink); cursor:pointer; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.sf-dab-root .sf-dab-space:hover { background:var(--sf-surface-hover); }
.sf-dab-root .sf-dab-space[aria-pressed="true"] { border-color:var(--sf-accent-border, var(--sf-accent)); background:var(--sf-accent-soft); }
.sf-dab-root .sf-dab-space-dot { width:9px; height:9px; border-radius:50%; background:var(--sf-ink-3); grid-row:1 / span 2; }
.sf-dab-root .sf-dab-space-dot[data-state="online"] { background:var(--sf-ok); }
.sf-dab-root .sf-dab-space-dot[data-state="unverified"] { background:var(--sf-warn); }
.sf-dab-root .sf-dab-space-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sf-dab-root .sf-dab-space-meta { grid-column:2; font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); color:var(--sf-ink-2); }
.sf-dab-root .sf-dab-chip { display:inline-flex; align-items:center; padding:2px 8px; border-radius:999px; border:1px solid var(--sf-border); font-size:var(--sf-font-meta, 15px); line-height:var(--sf-leading-meta, 22px); white-space:nowrap; }
.sf-dab-root .sf-dab-chip[data-tone="ok"] { color:var(--sf-ok); background:var(--sf-ok-soft); border-color:var(--sf-ok-border); }
.sf-dab-root .sf-dab-chip[data-tone="warn"] { color:var(--sf-warn); background:var(--sf-warn-soft); border-color:var(--sf-warn-border); }
.sf-dab-root .sf-dab-chip[data-tone="muted"] { color:var(--sf-ink-2); background:var(--sf-surface-subtle); }
.sf-dab-root .sf-dab-chip[data-tone="danger"] { color:var(--sf-danger); background:var(--sf-danger-soft); border-color:var(--sf-danger-border); }
.sf-dab-root .sf-dab-layout { display:grid; grid-template-columns:minmax(220px, 300px) minmax(0, 1fr); gap:12px; align-items:start; }
.sf-dab-root .sf-dab-agent-row { cursor:pointer; }
.sf-dab-root .sf-dab-agent-row[aria-pressed="true"] { border-color:var(--sf-accent-border, var(--sf-accent)); background:var(--sf-accent-soft); }
.sf-dab-root button:disabled { opacity:0.55; cursor:not-allowed; }
.sf-dab-root details > summary { padding:4px 0; cursor:pointer; }
.sf-dab-root .sf-dab-detail { display:flex; flex-direction:column; gap:10px; }
.sf-dab-root .sf-dab-perm { display:flex; flex-direction:column; align-items:flex-start; gap:6px; border-top:1px solid var(--sf-border); padding-top:10px; }
@media (max-width: 1120px) { .sf-dab-root .sf-dab-space-layout { grid-template-columns:minmax(0, 1fr); } .sf-dab-root .sf-dab-space-list { flex-direction:row; flex-wrap:wrap; } .sf-dab-root .sf-dab-space { width:auto; flex:1 1 180px; } }
@media (max-width: 900px) { .sf-dab-root .sf-dab-layout { grid-template-columns:minmax(0, 1fr); } }
`;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return "操作未完成，请稍后重试";
}

function Badge({ badge }: { readonly badge: AgentBadgeInfo }): ReactNode {
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        minWidth: 36,
        height: 28,
        padding: "0 5px",
        borderRadius: 6,
        background: "var(--sf-accent-soft)",
        color: "var(--sf-accent)",
        border: "1px solid var(--sf-accent-border, var(--sf-accent))",
        fontSize: "var(--sf-font-meta, 15px)",
        fontWeight: 700,
        flexShrink: 0,
      }}
    >
      {badge.shortMark}
    </span>
  );
}

function wbDotColor(state: WorkbuddyBoardState): string {
  if (state === "ready") return "var(--sf-ok)";
  if (state === "paired-idle") return "var(--sf-warn)";
  return "var(--sf-ink-3)";
}

/** 只把最新一次本机检查返回中的 workbuddy 条目合并进本机目录，保留其它应用已有的 scope/capabilities 不被降级。 */
function mergeWorkbuddyOnlyIntoCatalog(
  prev: LinkCatalog | null,
  prevDeviceId: string | null,
  incoming: LinkCatalog,
): LinkCatalog {
  if (!prev || prevDeviceId !== "local" || !Array.isArray(incoming.entries)) return incoming;
  const wbEntries = incoming.entries.filter((item): item is LinkEntry => Boolean(item) && item.app === "workbuddy");
  if (wbEntries.length === 0) return prev;
  const merged: LinkEntry[] = [];
  let inserted = false;
  for (const item of prev.entries) {
    if (item && item.app === "workbuddy") {
      if (!inserted) {
        merged.push(...wbEntries);
        inserted = true;
      }
    } else {
      merged.push(item);
    }
  }
  if (!inserted) merged.push(...wbEntries);
  return { ...prev, entries: merged };
}

export function DeviceAgentBoard(props: DeviceAgentBoardProps): ReactNode {
  const isActive = props.isActive !== false;
  const aliveRef = useRef(true);
  const loadSeqRef = useRef(0);
  const catalogSeqRef = useRef(0);
  const probeBusyRef = useRef(false);
  const runtimeBusyRef = useRef(false);
  const wbBusyRef = useRef(false);
  const wbCheckingRef = useRef(false);
  const sbBusyRef = useRef(false);
  const sbCheckingRef = useRef(false);
  const wbPairSeqRef = useRef(0);
  const wbCheckSeqRef = useRef(0);
  const sbGuideSeqRef = useRef(0);
  const sbCheckSeqRef = useRef(0);
  const probeSeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [catalogDeviceId, setCatalogDeviceId] = useState<string | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [stations, setStations] = useState<readonly StationDto[] | null>(null);
  const [stationsError, setStationsError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<readonly SessionDto[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);

  const [runtimeState, setRuntimeState] = useState<W3RuntimeState | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [envProbe, setEnvProbe] = useState<W3EnvironmentProbe | null>(null);
  const [envError, setEnvError] = useState<string | null>(null);

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("local");
  const [selectedApp, setSelectedApp] = useState<LinkApp>("dsh");
  const [probeBusy, setProbeBusy] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [configOpen, setConfigOpen] = useState(false);
  const [configInitialTab, setConfigInitialTab] = useState<"current" | "add">("current");
  const [configLocationOpen, setConfigLocationOpen] = useState(false);
  const [configLocationApp, setConfigLocationApp] = useState<LinkApp>("dsh");

  // WorkBuddy 接入引导（sessionUid 仅作内部工作目录锚点，不展示会话选择器、不绑定会话）
  const [wbSessionUid, setWbSessionUid] = useState<string | null>(null);
  const [wbPairing, setWbPairing] = useState<LinkWorkbuddyPairing | null>(null);
  const [wbPairingError, setWbPairingError] = useState<string | null>(null);
  const [wbBusy, setWbBusy] = useState(false);
  const [wbChecking, setWbChecking] = useState(false);
  const [wbFailedMessage, setWbFailedMessage] = useState<string | null>(null);
  const [wbExpanded, setWbExpanded] = useState(false);
  const [wbRegenConfirm, setWbRegenConfirm] = useState(false);

  // Antigravity / ZCode MCP 自配置备选
  const [sbSessionUid, setSbSessionUid] = useState<string | null>(null);
  const [sbGuide, setSbGuide] = useState<LinkSessionBridgeGuide | null>(null);
  const [sbError, setSbError] = useState<string | null>(null);
  const [sbNotice, setSbNotice] = useState<string | null>(null);
  const [sbState, setSbState] = useState<LinkSessionBridgeState | null>(null);
  const [sbDetail, setSbDetail] = useState<string | null>(null);
  const [sbBusy, setSbBusy] = useState(false);
  const [sbChecking, setSbChecking] = useState(false);
  const [sbRegenConfirm, setSbRegenConfirm] = useState(false);

  // 复制反馈
  const [copiedKind, setCopiedKind] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;
  const selectedAppRef = useRef(selectedApp);
  selectedAppRef.current = selectedApp;
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const catalogRef = useRef<LinkCatalog | null>(catalog);
  catalogRef.current = catalog;
  const catalogDeviceIdRef = useRef<string | null>(catalogDeviceId);
  catalogDeviceIdRef.current = catalogDeviceId;
  const badAnchorUidsRef = useRef<Set<string>>(new Set());
  const wbSessionUidRef = useRef<string | null>(wbSessionUid);
  wbSessionUidRef.current = wbSessionUid;
  const sbSessionUidRef = useRef<string | null>(sbSessionUid);
  sbSessionUidRef.current = sbSessionUid;

  const setWbAnchorUid = (next: string | null): void => {
    wbSessionUidRef.current = next;
    setWbSessionUid(next);
  };
  const setSbAnchorUid = (next: string | null): void => {
    sbSessionUidRef.current = next;
    setSbSessionUid(next);
  };

  const commitCatalog = useCallback((next: LinkCatalog, forDevice: string): void => {
    catalogRef.current = next;
    catalogDeviceIdRef.current = forDevice;
    setCatalog(next);
    setCatalogDeviceId(forDevice);
    setCatalogLoaded(true);
  }, []);

  const clearCatalog = useCallback((): void => {
    catalogRef.current = null;
    catalogDeviceIdRef.current = null;
    setCatalog(null);
    setCatalogDeviceId(null);
    setCatalogLoaded(false);
  }, []);

  const clearCopyTimer = (): void => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      loadSeqRef.current++;
      catalogSeqRef.current++;
      probeSeqRef.current++;
      wbPairSeqRef.current++;
      wbCheckSeqRef.current++;
      sbGuideSeqRef.current++;
      sbCheckSeqRef.current++;
      clearCopyTimer();
    };
  }, []);

  const loadCatalogOnly = useCallback(async (forDevice: string): Promise<void> => {
    const catSeq = ++catalogSeqRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await getLinkCatalog({ deviceId: forDevice });
      if (!aliveRef.current || catSeq !== catalogSeqRef.current || selectedDeviceRef.current !== forDevice) return;
      if (!res.ok) {
        setCatalogError(res.message);
        return;
      }
      if (!res.data || !Array.isArray(res.data.entries)) {
        setCatalogError("返回的探测结果格式无效");
        return;
      }
      commitCatalog(res.data, forDevice);
    } catch (error) {
      if (!aliveRef.current || catSeq !== catalogSeqRef.current || selectedDeviceRef.current !== forDevice) return;
      setCatalogError(errorMessage(error));
    } finally {
      // 只有仍持有最新 catalogSeq 的请求才能清 loading；若 seq 已被新请求/探测抢占，loading 由抢占者接管。
      if (aliveRef.current && catSeq === catalogSeqRef.current) setCatalogLoading(false);
    }
  }, [commitCatalog]);

  const refreshAll = useCallback(async (deviceOverride?: string): Promise<void> => {
    const dev = deviceOverride ?? selectedDeviceRef.current;
    const fullSeq = ++loadSeqRef.current;
    const catSeq = ++catalogSeqRef.current;
    setCatalogLoading(true);
    setCatalogError(null);
    setStationsError(null);
    setSessionsError(null);
    setRuntimeError(null);
    let results: [
      Awaited<ReturnType<typeof getLinkCatalog>>,
      Awaited<ReturnType<typeof fetchSuperfish<StationDto[]>>>,
      Awaited<ReturnType<typeof fetchSuperfish<SessionDto[]>>>,
      Awaited<ReturnType<typeof w3StorageApi.runtimeState>>,
    ];
    try {
      results = await Promise.all([
        getLinkCatalog({ deviceId: dev }),
        fetchSuperfish<StationDto[]>("/stations"),
        fetchSuperfish<SessionDto[]>("/sessions"),
        w3StorageApi.runtimeState(),
      ]);
    } catch (error) {
      if (!aliveRef.current) return;
      if (catSeq === catalogSeqRef.current) setCatalogLoading(false);
      if (fullSeq !== loadSeqRef.current) return;
      setCatalogError(`读取失败：${errorMessage(error)}`);
      return;
    }
    if (!aliveRef.current) return;
    const [catRes, stRes, sesRes, rtRes] = results;
    if (catSeq === catalogSeqRef.current && selectedDeviceRef.current === dev) {
      setCatalogLoading(false);
      if (catRes.ok && catRes.data && Array.isArray(catRes.data.entries)) {
        commitCatalog(catRes.data, dev);
      } else if (!catRes.ok) {
        setCatalogError(catRes.message);
      } else {
        setCatalogError("返回的探测结果格式无效");
      }
    }
    if (fullSeq !== loadSeqRef.current) return;
    if (stRes.ok) {
      setStations(Array.isArray(stRes.data) ? stRes.data : []);
    } else {
      setStationsError(stRes.message);
    }
    if (sesRes.ok && Array.isArray(sesRes.data)) {
      setSessions(sesRes.data);
    } else if (!sesRes.ok) {
      setSessionsError(sesRes.message);
    }
    if (rtRes.ok) {
      setRuntimeState(rtRes.data);
    } else {
      setRuntimeError(rtRes.message);
    }
  }, [commitCatalog]);

  useEffect(() => {
    if (!isActive) return;
    void refreshAll(selectedDeviceRef.current);
  }, [isActive, refreshAll]);

  const selectDevice = (next: string): void => {
    if (next === selectedDeviceRef.current) return;
    // 同步更新设备快照，立即作废旧设备的探测/提示词/状态在途响应。
    selectedDeviceRef.current = next;
    probeSeqRef.current++;
    probeBusyRef.current = false;
    setProbeBusy(false);
    setProbeError(null);
    wbPairSeqRef.current++;
    wbCheckSeqRef.current++;
    sbGuideSeqRef.current++;
    sbCheckSeqRef.current++;
    clearCatalog();
    setCatalogError(null);
    setSelectedDeviceId(next);
    void loadCatalogOnly(next);
  };

  const probe = async (appOverride?: LinkApp): Promise<void> => {
    if (probeBusyRef.current) return;
    const targetDevice = selectedDeviceRef.current;
    const probeSeq = ++probeSeqRef.current;
    // 抢占 catalog 写序的同时立即释放旧 GET 的 catalogLoading（P2-4），本操作自身用 probeBusy 表示忙碌。
    const writeSeq = ++catalogSeqRef.current;
    setCatalogLoading(false);
    probeBusyRef.current = true;
    setProbeBusy(true);
    setProbeError(null);
    const isCurrentProbe = (): boolean => aliveRef.current && probeSeq === probeSeqRef.current && selectedDeviceRef.current === targetDevice;
    try {
      const res = await probeLinkDevice(appOverride ? { deviceId: targetDevice, app: appOverride } : { deviceId: targetDevice });
      // 已切到别的设备：直接丢弃结果，绝不作废新设备的新 GET，也绝不覆盖新目录。
      if (!isCurrentProbe()) return;
      if (!res.ok) {
        setProbeError(`探测失败：${res.message}`);
        return;
      }
      if (!res.data || !Array.isArray(res.data.entries)) {
        setProbeError("探测失败：返回的探测结果格式无效");
        return;
      }
      if (writeSeq === catalogSeqRef.current) {
        setCatalogLoading(false);
        commitCatalog(res.data, targetDevice);
        setCatalogError(null);
      }
    } catch (error) {
      if (isCurrentProbe()) setProbeError(`探测失败：${errorMessage(error)}`);
    } finally {
      if (probeSeq === probeSeqRef.current) {
        probeBusyRef.current = false;
        if (aliveRef.current) setProbeBusy(false);
      }
      if (aliveRef.current && writeSeq === catalogSeqRef.current) setCatalogLoading(false);
    }
  };

  const probeRuntime = async (): Promise<void> => {
    if (runtimeBusyRef.current) return;
    runtimeBusyRef.current = true;
    setRuntimeBusy(true);
    setEnvError(null);
    setRuntimeError(null);
    try {
      const [envRes, rtRes] = await Promise.all([w3StorageApi.environmentProbe(), w3StorageApi.runtimeProbe()]);
      if (!aliveRef.current) return;
      if (envRes.ok) setEnvProbe(envRes.data);
      else setEnvError(envRes.message);
      if (!rtRes.ok) setRuntimeError(rtRes.message);
      const stateRes = await w3StorageApi.runtimeState();
      if (aliveRef.current && stateRes.ok) setRuntimeState(stateRes.data);
    } catch (error) {
      if (aliveRef.current) setEnvError(errorMessage(error));
    } finally {
      runtimeBusyRef.current = false;
      if (aliveRef.current) setRuntimeBusy(false);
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

  const NO_ANCHOR_MESSAGE = "还没有可用的本机工作目录记录，请先在左侧新建一个会话并发出第一条消息后重试（只借它的目录参数，不会绑定或修改它）";
  const BAD_ANCHOR_RETRY_HINT = "（已跳过这条工作目录失效或不可用的会话记录，再次点击将自动尝试下一条可用候选；若仍无候选请确认本机有已发出消息的工作目录会话）";
  // 路由将配对/桥接的 INVALID_INPUT 统一映射为 wire code「AGENT_LINK_INVALID_INPUT」（message 常为通用中文文案）；
  // 这类错误在配对/桥接入口只对应锚点会话标识/状态/本地工作目录不可用（换候选即可避开），UNSUPPORTED/UNAVAILABLE 不会命中。
  const isBadAnchorWorkspaceError = (code: string | undefined, message: string): boolean =>
    code === "AGENT_LINK_INVALID_INPUT"
    || code === "INVALID_INPUT"
    || message.includes("源会话缺少")
    || message.includes("源会话不存在")
    || message.includes("源会话已关闭");

  /** 仅在用户显式点击的 handler 内调用：优先用当前列表挑锚点，为空时同步一次会话再拉取列表。 */
  const resolveAnchorSessionUid = async (
    applyUid: (next: string | null) => void,
    isStillValid: () => boolean,
  ): Promise<string | null> => {
    if (!isStillValid()) return null;
    const fromLocal = pickAnchorSessionUid(sessionsRef.current, badAnchorUidsRef.current);
    if (fromLocal) {
      if (!isStillValid()) return null;
      applyUid(fromLocal);
      return fromLocal;
    }
    try {
      await fetchSuperfish("/sessions/sync", jsonRequestInit({}));
    } catch {
      // 同步接口异常时降级继续拉一次现有列表，不卡死按钮。
    }
    if (!aliveRef.current || !isStillValid()) return null;
    let fresh: readonly SessionDto[] | null = null;
    try {
      const res = await fetchSuperfish<SessionDto[]>("/sessions");
      if (res.ok && Array.isArray(res.data)) fresh = res.data;
    } catch {
      fresh = null;
    }
    // P2-5：await 之后写回任何 state/ref 前必须先校验调用方 seq/设备/应用上下文仍然有效。
    if (!aliveRef.current || !isStillValid()) return null;
    if (fresh !== null) {
      sessionsRef.current = fresh;
      setSessions(fresh);
      setSessionsError(null);
    }
    const pool = fresh ?? sessionsRef.current;
    let picked = pickAnchorSessionUid(pool, badAnchorUidsRef.current);
    if (!picked) {
      // 防止一次瞬时目录故障把所有候选永久拉黑到刷新页面：sync 后仍全在黑名单但存在基本合格会话时，清空黑名单重挑一次。
      const anyBasicCandidate = pickAnchorSessionUid(pool);
      if (anyBasicCandidate && badAnchorUidsRef.current.size > 0) {
        if (!isStillValid()) return null;
        badAnchorUidsRef.current.clear();
        picked = pickAnchorSessionUid(pool);
      }
    }
    if (!picked || !isStillValid()) return null;
    applyUid(picked);
    return picked;
  };

  const generateWbPairing = async (): Promise<void> => {
    if (wbBusyRef.current) return;
    if (selectedDeviceRef.current !== "local") return;
    const forDevice = selectedDeviceRef.current;
    const seq = ++wbPairSeqRef.current;
    const scopeStillValid = (): boolean =>
      aliveRef.current && seq === wbPairSeqRef.current && selectedDeviceRef.current === "local" && selectedAppRef.current === "workbuddy";
    wbBusyRef.current = true;
    setWbBusy(true);
    setWbPairingError(null);
    try {
      let uid = wbSessionUidRef.current;
      if (!uid) uid = await resolveAnchorSessionUid(setWbAnchorUid, scopeStillValid);
      if (!scopeStillValid() || selectedDeviceRef.current !== forDevice) return;
      if (!uid) {
        setWbPairingError(NO_ANCHOR_MESSAGE);
        return;
      }
      if (wbSessionUidRef.current !== uid) setWbAnchorUid(uid);
      const isCurrent = (): boolean =>
        scopeStillValid() && wbSessionUidRef.current === uid && selectedDeviceRef.current === forDevice;
      setWbPairing(null);
      setWbExpanded(false);
      setWbRegenConfirm(false);
      clearCopyTimer();
      setCopiedKind(null);
      setCopyError(null);
      const res = await requestWorkbuddyPairing(uid);
      // 响应迟到且锚点/设备已切换：丢弃，绝不把旧工作目录的配对码写到新上下文名下。
      if (!isCurrent()) return;
      if (!res.ok) {
        if (isBadAnchorWorkspaceError(res.code, res.message)) {
          badAnchorUidsRef.current.add(uid);
          setWbAnchorUid(null);
          setWbPairingError(`${res.message}${BAD_ANCHOR_RETRY_HINT}`);
        } else {
          setWbPairingError(res.message);
        }
        return;
      }
      setWbPairing(res.data);
      setWbFailedMessage(null);
    } catch (error) {
      if (aliveRef.current && seq === wbPairSeqRef.current) setWbPairingError(errorMessage(error));
    } finally {
      if (seq === wbPairSeqRef.current) {
        wbBusyRef.current = false;
        if (aliveRef.current) setWbBusy(false);
      }
    }
  };

  const checkWbStatus = async (): Promise<void> => {
    if (selectedDeviceRef.current !== "local") return;
    if (wbCheckingRef.current) return;
    const forDevice = selectedDeviceRef.current;
    const seq = ++wbCheckSeqRef.current;
    const scopeStillValid = (): boolean =>
      aliveRef.current && seq === wbCheckSeqRef.current && selectedDeviceRef.current === "local" && selectedAppRef.current === "workbuddy";
    const writeSeq = ++catalogSeqRef.current;
    setCatalogLoading(false);
    wbCheckingRef.current = true;
    setWbChecking(true);
    try {
      let uid = wbSessionUidRef.current;
      if (!uid) uid = await resolveAnchorSessionUid(setWbAnchorUid, scopeStillValid);
      if (!scopeStillValid() || selectedDeviceRef.current !== forDevice) return;
      if (!uid) {
        setWbFailedMessage(NO_ANCHOR_MESSAGE);
        return;
      }
      if (wbSessionUidRef.current !== uid) setWbAnchorUid(uid);
      const isCurrent = (): boolean =>
        scopeStillValid() && wbSessionUidRef.current === uid && selectedDeviceRef.current === forDevice;
      const res = await probeLinkDevice({ deviceId: forDevice, app: "workbuddy", sessionUid: uid });
      if (!isCurrent()) return;
      if (!res.ok) {
        if (isBadAnchorWorkspaceError(res.code, res.message)) {
          badAnchorUidsRef.current.add(uid);
          setWbAnchorUid(null);
          setWbFailedMessage(`${res.message}${BAD_ANCHOR_RETRY_HINT}`);
        } else {
          setWbFailedMessage(res.message);
        }
        return;
      }
      setWbFailedMessage(null);
      if (res.data && Array.isArray(res.data.entries) && writeSeq === catalogSeqRef.current) {
        setCatalogLoading(false);
        const mergedCatalog = mergeWorkbuddyOnlyIntoCatalog(catalogRef.current, catalogDeviceIdRef.current, res.data);
        commitCatalog(mergedCatalog, "local");
        setCatalogError(null);
      }
    } catch (error) {
      if (scopeStillValid()) setWbFailedMessage(errorMessage(error));
    } finally {
      if (seq === wbCheckSeqRef.current) {
        wbCheckingRef.current = false;
        if (aliveRef.current) setWbChecking(false);
      }
      if (aliveRef.current && writeSeq === catalogSeqRef.current) setCatalogLoading(false);
    }
  };

  const generateBridge = async (): Promise<void> => {
    const appName = selectedAppRef.current;
    if (appName !== "antigravity" && appName !== "zcode") return;
    if (selectedDeviceRef.current !== "local") return;
    if (sbBusyRef.current) return;
    const seq = ++sbGuideSeqRef.current;
    const scopeStillValid = (): boolean =>
      aliveRef.current && seq === sbGuideSeqRef.current && selectedAppRef.current === appName && selectedDeviceRef.current === "local";
    sbBusyRef.current = true;
    setSbBusy(true);
    setSbError(null);
    try {
      let uid = sbSessionUidRef.current;
      if (!uid) uid = await resolveAnchorSessionUid(setSbAnchorUid, scopeStillValid);
      if (!scopeStillValid()) return;
      if (!uid) {
        setSbRegenConfirm(false);
        setSbError(NO_ANCHOR_MESSAGE);
        return;
      }
      if (sbSessionUidRef.current !== uid) setSbAnchorUid(uid);
      const isCurrent = (): boolean =>
        scopeStillValid() && sbSessionUidRef.current === uid;
      setSbNotice(null);
      setSbGuide(null);
      setSbRegenConfirm(false);
      clearCopyTimer();
      setCopiedKind(null);
      setCopyError(null);
      const res = await requestSessionBridgeGuide({ sessionUid: uid, app: appName, deviceId: "local" });
      // 锚点/应用/设备已切换：旧指令迟到不展示。
      if (!isCurrent()) return;
      if (!res.ok) {
        setSbRegenConfirm(false);
        if (isBadAnchorWorkspaceError(res.code, res.message)) {
          badAnchorUidsRef.current.add(uid);
          setSbAnchorUid(null);
          setSbError(`${res.message}${BAD_ANCHOR_RETRY_HINT}`);
        } else {
          setSbError(res.message);
        }
        return;
      }
      setSbGuide(res.data);
      setSbRegenConfirm(false);
    } catch (error) {
      if (scopeStillValid()) {
        setSbRegenConfirm(false);
        setSbError(errorMessage(error));
      }
    } finally {
      if (seq === sbGuideSeqRef.current) {
        sbBusyRef.current = false;
        if (aliveRef.current) setSbBusy(false);
      }
    }
  };

  const checkBridge = async (): Promise<void> => {
    const appName = selectedAppRef.current;
    if (appName !== "antigravity" && appName !== "zcode") return;
    if (selectedDeviceRef.current !== "local") return;
    if (sbCheckingRef.current) return;
    const seq = ++sbCheckSeqRef.current;
    const scopeStillValid = (): boolean =>
      aliveRef.current && seq === sbCheckSeqRef.current && selectedAppRef.current === appName && selectedDeviceRef.current === "local";
    sbCheckingRef.current = true;
    setSbChecking(true);
    setSbError(null);
    try {
      let uid = sbSessionUidRef.current;
      if (!uid) uid = await resolveAnchorSessionUid(setSbAnchorUid, scopeStillValid);
      if (!scopeStillValid()) return;
      if (!uid) {
        setSbError(NO_ANCHOR_MESSAGE);
        return;
      }
      if (sbSessionUidRef.current !== uid) setSbAnchorUid(uid);
      const isCurrent = (): boolean =>
        scopeStillValid() && sbSessionUidRef.current === uid;
      const res = await probeSessionBridge({ sessionUid: uid, app: appName, deviceId: "local" });
      if (!isCurrent()) return;
      if (!res.ok) {
        if (isBadAnchorWorkspaceError(res.code, res.message)) {
          badAnchorUidsRef.current.add(uid);
          setSbAnchorUid(null);
          setSbError(`${res.message}${BAD_ANCHOR_RETRY_HINT}`);
        } else {
          setSbError(res.message);
        }
        return;
      }
      setSbState(res.data.state);
      setSbDetail(res.data.detail);
    } catch (error) {
      if (scopeStillValid()) setSbError(errorMessage(error));
    } finally {
      if (seq === sbCheckSeqRef.current) {
        sbCheckingRef.current = false;
        if (aliveRef.current) setSbChecking(false);
      }
    }
  };

  useEffect(() => {
    // 切换 Agent 或设备：作废在途响应、重置在途锁与旧提示词/确认状态，并重置内部锚点。
    wbPairSeqRef.current++;
    wbCheckSeqRef.current++;
    sbGuideSeqRef.current++;
    sbCheckSeqRef.current++;
    wbBusyRef.current = false;
    setWbBusy(false);
    wbCheckingRef.current = false;
    setWbChecking(false);
    sbBusyRef.current = false;
    setSbBusy(false);
    sbCheckingRef.current = false;
    setSbChecking(false);
    setWbAnchorUid(null);
    setSbAnchorUid(null);
    setWbPairing(null);
    setWbPairingError(null);
    setWbFailedMessage(null);
    setWbExpanded(false);
    setWbRegenConfirm(false);
    setSbGuide(null);
    setSbError(null);
    setSbNotice(null);
    setSbState(null);
    setSbDetail(null);
    setSbRegenConfirm(false);
    clearCopyTimer();
    setCopiedKind(null);
    setCopyError(null);
  }, [selectedApp, selectedDeviceId]);

  useEffect(() => {
    // 本机设备下自动为内部工作目录锚点填入首个可用会话（纯本地 state，不发任何请求）。
    if (selectedDeviceId !== "local") return;
    const next = pickAnchorSessionUid(sessions, badAnchorUidsRef.current);
    if (!next) return;
    if (!wbSessionUid || badAnchorUidsRef.current.has(wbSessionUid)) setWbAnchorUid(next);
    if (!sbSessionUid || badAnchorUidsRef.current.has(sbSessionUid)) setSbAnchorUid(next);
  }, [sessions, selectedDeviceId, selectedApp, wbSessionUid, sbSessionUid]);

  const devices = useMemo(
    () => buildBoardDevices(catalog?.devices, stations as unknown as readonly Record<string, unknown>[] | null),
    [catalog, stations],
  );
  const currentDevice = devices.find((device) => device.deviceId === selectedDeviceId) ?? null;
  const currentDeviceLabel = currentDevice?.label ?? (selectedDeviceId === "local" ? "本机" : selectedDeviceId);
  const activeCatalog = catalog !== null && catalogDeviceId === selectedDeviceId ? catalog : null;
  const buckets = useMemo(
    () => classifyBoardAgents(activeCatalog?.entries, { isLocal: selectedDeviceId === "local" }),
    [activeCatalog, selectedDeviceId],
  );
  const currentItem: BoardAgentItem = buckets.all.find((item) => item.app === selectedApp) ?? buckets.all[0]!;
  const wbEntry = selectedDeviceId === "local" && catalog !== null && catalogDeviceId === "local"
    ? linkEntryForApp(catalog.entries, "workbuddy")
    : null;
  const wbState = classifyWorkbuddyBoardState(wbEntry, wbFailedMessage);
  const env = envProbe ?? runtimeState?.environment ?? null;
  const currentStation = selectedDeviceId === "local"
    ? null
    : (stations ?? []).find((station) => station && station.nodeId === selectedDeviceId) ?? null;

  const renderAgentRow = (item: BoardAgentItem): ReactNode => {
    const active = selectedApp === item.app;
    const status = boardAgentStatus(item, { isLocal: selectedDeviceId === "local", wbState });
    return (
      <button
        key={item.app}
        type="button"
        className="sf-dab-agent-row"
        aria-pressed={active}
        onClick={() => setSelectedApp(item.app)}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          width: "100%",
          textAlign: "left",
          padding: "8px 10px",
          border: `1px solid ${BORDER}`,
          borderRadius: "var(--sf-r-ctrl, 8px)",
          background: "var(--sf-surface)",
          color: "var(--sf-ink)",
          fontSize: "var(--sf-font-body, 15px)",
          lineHeight: "var(--sf-leading-body, 22px)",
          cursor: "pointer",
        }}
      >
        <Badge badge={item.badge} />
        <span style={{ flex: 1, minWidth: 0, fontWeight: 600 }}>{linkAppDisplayName(item.app)}</span>
        <span className="sf-dab-chip" data-tone={status.tone}>{status.label}</span>
      </button>
    );
  };

  const renderTierAndCapabilities = (entry: LinkEntry): ReactNode => {
    const guide = linkTierGuidance(entry);
    if (entry.scope === null || entry.scope === undefined) {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <p style={HINT}>尚未完成本次连接核验，点击下方检测连接后显示真实可用能力。</p>
          {guide.verified.length > 0 && (
            <p style={HINT}>{`已识别可用档位：${guide.verified.map((tier) => LINK_TIER_LABEL[tier]).join("、")}`}</p>
          )}
        </div>
      );
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <strong style={F15}>能力说明</strong>
        <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
          {linkCapabilityNotes(entry).map((note) => (
            <li key={note} style={F15}>{note}</li>
          ))}
        </ul>
        <strong style={F15}>四档能力</strong>
        <ul aria-label={`${currentItem.badge.label} 四档能力`} style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
          {guide.ordered.map((tierItem) => (
            <li key={tierItem.tier} style={F15}>
              {`${tierItem.label}：${tierItem.evidenceLabel}${tierItem.reason ? `：${tierItem.reason}` : ""}${tierItem.recommended ? " · 推荐" : ""}`}
            </li>
          ))}
        </ul>
      </div>
    );
  };

  const renderWorkbuddyPanel = (): ReactNode => {
    if (selectedDeviceId !== "local") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <strong style={F16}>WorkBuddy 接入引导</strong>
          <p style={F15}>WorkBuddy 的 MCP 接入提示词与本机连接器配对目前仅支持本机设备；切换到「本机」设备可生成接入提示词，远端设备请在对应机器本地配置或使用上方直接连接。</p>
          <div style={ROW}>
            <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe("workbuddy")}>
              {probeBusy ? "正在探测…" : "重新探测此设备"}
            </button>
          </div>
        </div>
      );
    }
    return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <strong style={F16}>WorkBuddy 接入引导</strong>
      <p style={F15}>第 1 步：把下面第 1 步提示词发给 WorkBuddy 里任意一个会话，让它把本地连接器写进配置（只改 superfish-link 一项，不影响其它配置）。配置文件是 mcp.json（不带点）。</p>
      <p style={F15}>第 2 步：你本人到 WorkBuddy「专家 · 技能 · 连接器 → 连接器 → 自定义连接器」里给 superfish-link 点「信任」（AI 不能代点）。</p>
      <p style={F15}>第 3 步：在 WorkBuddy 里新建一个会话（新任务），发送第 2 步口令；那条新会话就会开始循环接单。</p>
      <p style={HINT}>提示词只按工作目录生成，不会绑定或改动你在本页之外的任何会话。</p>

      {wbState === "unpaired" && (
        <div style={ROW}>
          <button
            type="button"
            style={PRIMARY}
            disabled={wbBusy}
            onClick={() => void generateWbPairing()}
          >
            {wbBusy ? "正在生成接入提示词…" : "生成接入提示词"}
          </button>
        </div>
      )}

      {wbState === "paired-idle" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <p style={HINT}>当前已配对但暂停接单。若重新生成配对码并在新会话配对，会替换当前配对关系，原绑定该连接的项目会话会失效。</p>
          {!wbRegenConfirm ? (
            <div style={ROW}>
              <button type="button" style={BTN} disabled={wbBusy} onClick={() => void checkWbStatus()}>
                {wbChecking ? "正在检查连接状态…" : "检查连接状态"}
              </button>
              <button type="button" style={BTN} disabled={wbBusy} onClick={() => setWbRegenConfirm(true)}>
                重新生成配对码
              </button>
            </div>
          ) : (
            <div style={{ ...CARD, padding: 10 }}>
              <p style={F15}>确认重新生成配对码并替换当前配对关系吗？确认前不会发送任何请求。</p>
              <div style={ROW}>
                <button type="button" style={PRIMARY} disabled={wbBusy} onClick={() => void generateWbPairing()}>
                  {wbBusy ? "正在生成接入提示词…" : "确认重新生成"}
                </button>
                <button type="button" style={BTN} disabled={wbBusy} onClick={() => setWbRegenConfirm(false)}>
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {wbState === "ready" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {wbPairing ? (
            <>
              <div style={ROW}>
                <button type="button" style={PRIMARY} onClick={() => void copyText("wb-reconnect", wbPairing.reconnectPrompt)}>
                  复制继续接单口令
                </button>
                {copiedKind === "wb-reconnect" && <span role="status" style={OK}>已复制</span>}
              </div>
              <p style={HINT}>下方已展示此前生成的接入提示词，可直接查看复制，不会自动重新生成配对码。</p>
            </>
          ) : (
            <>
              <p style={HINT}>当前连接已配对并正在接单；继续接单口令在生成接入提示词时已一并给出。若原 WorkBuddy 会话中断需要重新配对，可在下方确认后重新生成（会替换现有配对关系）。</p>
              {!wbRegenConfirm ? (
                <div style={ROW}>
                  <button type="button" style={BTN} disabled={wbBusy} onClick={() => setWbRegenConfirm(true)}>
                    重新生成配对提示词（替换现有配对）
                  </button>
                </div>
              ) : (
                <div style={{ ...CARD, padding: 10 }}>
                  <p style={F15}>确认重新生成配对提示词并替换当前配对关系吗？若后端正在接单可能拒绝发码，结果会如实显示。</p>
                  <div style={ROW}>
                    <button type="button" style={PRIMARY} disabled={wbBusy} onClick={() => void generateWbPairing()}>
                      {wbBusy ? "正在生成接入提示词…" : "确认重新生成"}
                    </button>
                    <button type="button" style={BTN} disabled={wbBusy} onClick={() => setWbRegenConfirm(false)}>
                      取消
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {wbPairingError && <div role="alert" style={WARN}>{wbPairingError}</div>}
      {wbPairing && (
        <div className="sf-dab-wb-prompts" style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 320, overflowY: "auto" }}>
          <p style={F15}>{`本次接入使用的工作目录：${wbPairing.workspace}`}</p>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <strong style={F15}>第 1 步提示词</strong>
            <pre style={{ ...PRE, maxHeight: wbExpanded ? "none" : 110 }}>{wbPairing.setupPrompt}</pre>
            <div style={ROW}>
              <button type="button" style={BTN} onClick={() => setWbExpanded((prev) => !prev)}>{wbExpanded ? "收起" : "展开全文"}</button>
              <button type="button" style={BTN} onClick={() => void copyText("wb1", wbPairing.setupPrompt)}>复制第 1 步提示词</button>
              {copiedKind === "wb1" && <span role="status" style={OK}>已复制</span>}
            </div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <strong style={F15}>第 2 步口令</strong>
            <pre style={PRE}>{wbPairing.pairRunPrompt}</pre>
            <div style={ROW}>
              <button type="button" style={BTN} onClick={() => void copyText("wb2", wbPairing.pairRunPrompt)}>复制第 2 步口令</button>
              {copiedKind === "wb2" && <span role="status" style={OK}>已复制</span>}
            </div>
            <p style={HINT}>配置文件是 mcp.json（不带点），信任需你本人点击；只合并 superfish-link 一项并保留其它服务。</p>
          </div>
        </div>
      )}
      {copyError && <div role="alert" style={WARN}>{copyError}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", borderTop: `1px solid ${BORDER}`, paddingTop: 8 }}>
        <div role="status" data-wb-state={wbState} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span aria-hidden="true" style={{ width: 10, height: 10, borderRadius: 5, background: wbDotColor(wbState), display: "inline-block" }} />
          <strong style={F15}>{wbState === "ready" ? "已接入可接单" : wbState === "paired-idle" ? "已配对待接单" : "待配对"}</strong>
        </div>
        {wbState !== "paired-idle" && (
          <button
            type="button"
            style={BTN}
            disabled={wbChecking}
            onClick={() => void checkWbStatus()}
          >
            {wbChecking ? "正在检查连接状态…" : "检查连接状态"}
          </button>
        )}
        {wbState === "paired-idle" && wbPairing && (
          <>
            <button type="button" style={BTN} onClick={() => void copyText("wb-reconnect", wbPairing.reconnectPrompt)}>复制继续接单口令</button>
            {copiedKind === "wb-reconnect" && <span role="status" style={OK}>已复制</span>}
          </>
        )}
      </div>
      {wbFailedMessage && <p role="alert" style={WARN}>{`检查失败：${wbFailedMessage}`}</p>}
    </div>
    );
  };

  const renderBridgeFallback = (): ReactNode => (
    <div className="sf-dab-bridge" style={{ ...CARD, display: "flex", flexDirection: "column", gap: 8 }}>
      <strong style={F15}>备选：通过 MCP 提示词让应用里的会话自己接单</strong>
      {selectedDeviceId !== "local" ? (
        <p style={HINT}>MCP 自配置备选桥目前仅支持本机设备，远端请使用直接连接。</p>
      ) : (
        <>
          <p style={HINT}>无需选择本机会话；指令按工作目录生成，生成后在目标应用当前会话中发送即可。桥接任务会派给该工作目录下正在接单的会话。</p>
          <div style={ROW}>
            {!(sbState === "paired-idle" && sbRegenConfirm) && (
              <button
                type="button"
                style={BTN}
                disabled={sbBusy}
                onClick={() => {
                  if (sbState === "paired-idle") {
                    setSbRegenConfirm(true);
                    return;
                  }
                  void generateBridge();
                }}
              >
                {sbBusy ? "正在生成接入提示词…" : "生成 MCP 接入提示词"}
              </button>
            )}
            <button
              type="button"
              style={BTN}
              disabled={sbChecking}
              onClick={() => void checkBridge()}
            >
              {sbChecking ? "正在检查状态…" : "检查状态"}
            </button>
          </div>
          {sbState === "paired-idle" && sbRegenConfirm && (
            <div style={{ ...CARD, padding: 10 }}>
              <p style={F15}>当前工作目录已配对桥接会话，重新生成会轮换配对口令；未确认前不会发送请求。</p>
              <div style={ROW}>
                <button type="button" style={PRIMARY} disabled={sbBusy} onClick={() => void generateBridge()}>
                  {sbBusy ? "正在生成接入提示词…" : "确认重新生成"}
                </button>
                <button type="button" style={BTN} disabled={sbBusy} onClick={() => setSbRegenConfirm(false)}>
                  取消
                </button>
              </div>
            </div>
          )}
          {sbError && <div role="alert" style={WARN}>{sbError}</div>}
          {sbNotice && <p role="status" style={OK}>{sbNotice}</p>}
          {sbGuide && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <p style={HINT}>{`工作目录：${sbGuide.workspace}`}</p>
              <p style={HINT}>{`配置文件：${sbGuide.mcpConfigPath}（仅添加 ${sbGuide.mcpName} 一项）`}</p>
              <p style={HINT}>{`有效期至 ${new Date(sbGuide.expiresAt).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" })}`}</p>
              <pre style={PRE}>{sbGuide.setupPrompt}</pre>
              <div style={ROW}>
                <button type="button" style={BTN} onClick={() => void copyText("sb1", sbGuide.setupPrompt)}>复制第 1 步提示词</button>
                {copiedKind === "sb1" && <span role="status" style={OK}>已复制</span>}
              </div>
              <pre style={PRE}>{sbGuide.pairRunPrompt}</pre>
              <div style={ROW}>
                <button type="button" style={BTN} onClick={() => void copyText("sb2", sbGuide.pairRunPrompt)}>复制配对口令（第 2 步）</button>
                {copiedKind === "sb2" && <span role="status" style={OK}>已复制</span>}
              </div>
              <p style={HINT}>{`界面入口：${sbGuide.uiEntry}；生效规则：${sbGuide.activationNote}`}</p>
              {sbState === "paired-idle" && (
                <div style={ROW}>
                  <button type="button" style={BTN} onClick={() => void copyText("sb-resume", sbGuide.resumePrompt)}>复制继续接单口令</button>
                  {copiedKind === "sb-resume" && <span role="status" style={OK}>已复制</span>}
                </div>
              )}
            </div>
          )}
          {sbState && (
            <p role="status" style={F15}>
              {`状态：${sbState === "online" ? "在线可接单" : sbState === "paired-idle" ? "已配对未接单" : "待配对"}${sbDetail ? ` · ${sbDetail}` : ""}`}
            </p>
          )}
        </>
      )}
    </div>
  );

  const renderRightPanel = (item: BoardAgentItem): ReactNode => {
    const status = boardAgentStatus(item, { isLocal: selectedDeviceId === "local", wbState });
    const header = (
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <Badge badge={item.badge} />
        <strong style={F16}>{linkAppDisplayName(item.app)}</strong>
        <span className="sf-dab-chip" data-tone={status.tone}>{status.label}</span>
      </div>
    );

    // WorkBuddy 与 ChatGPT 面板先于 missing 提前返回渲染，避免被「校正本机程序位置」引导页拦截。
    if (selectedApp === "workbuddy") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          {renderWorkbuddyPanel()}
        </div>
      );
    }

    if (selectedApp === "dsh" && selectedDeviceId === "local") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          <p style={F15}>本机 DeepSeek Harness 原生已连接，可直接使用，无需任何配置或接入提示词。</p>
          <p style={HINT}>支持在本机侧栏会话中原生接续对话，也可在项目会话里选择指定本机会话接续；模型跟随宿主默认设置，无需单独指定。</p>
        </div>
      );
    }

    if (selectedApp === "dsh" && selectedDeviceId !== "local") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          <p style={F15}>远端设备上的 DeepSeek Harness 需通过跨设备连接核验后使用；未核验前不会按已连接处理。</p>
          <div style={ROW}>
            <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe(selectedApp)}>
              {probeBusy ? "正在检测连接…" : "检测连接"}
            </button>
          </div>
        </div>
      );
    }

    if (selectedApp === "chatgpt") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          <p style={F15}>普通 ChatGPT 桌面版没有公开第三方控制接口，无法自动收发消息；如需使用 ChatGPT 系模型能力，请使用「包内 Codex」。</p>
          <div style={ROW}>
            <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe()}>
              {probeBusy ? "正在探测…" : `重新探测${selectedDeviceId === "local" ? "本机" : "此设备"}`}
            </button>
          </div>
        </div>
      );
    }

    if (selectedApp === "codex" || selectedApp === "antigravity" || selectedApp === "zcode") {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          {item.detail && <p style={HINT}>{item.detail}</p>}
          {(selectedApp === "antigravity" || selectedApp === "zcode") && (
            <strong style={F15}>直接连接（推荐）</strong>
          )}
          {selectedApp === "codex" && (
            <p style={F15}>直连应用，无需提示词；支持只读沙箱模式的后台对话（不修改项目文件），具体可用能力以点击「检测连接」后的核验结果为准。</p>
          )}
          {item.entry && renderTierAndCapabilities(item.entry)}
          <div style={ROW}>
            <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe(selectedApp)}>
              {probeBusy ? "正在检测连接…" : "检测连接"}
            </button>
          </div>
          {(selectedApp === "antigravity" || selectedApp === "zcode") && renderBridgeFallback()}
        </div>
      );
    }

    if (item.bucket === "missing") {
      const pending = item.entry?.installed === null;
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {header}
          <p style={F15}>{pending ? "尚未完成探测确认" : "未在当前设备识别到该应用"}</p>
          {item.detail && <p style={HINT}>{item.detail}</p>}
          <div style={ROW}>
            <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe()}>
              {`重新探测${selectedDeviceId === "local" ? "本机" : "此设备"}`}
            </button>
            {selectedDeviceId === "local" && (
              <button
                type="button"
                style={BTN}
                onClick={() => {
                  setConfigInitialTab("current");
                  setConfigLocationOpen(true);
                  setConfigLocationApp(item.app);
                  setConfigOpen(true);
                }}
              >
                校正本机程序位置
              </button>
            )}
          </div>
          <p style={HINT}>若应用已安装但仍未识别，可到「设备设置」里校正本机程序位置或数据目录后重新探测。</p>
        </div>
      );
    }

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {header}
        {item.detail && <p style={HINT}>{item.detail}</p>}
        {item.entry && renderTierAndCapabilities(item.entry)}
        <div style={ROW}>
          <button type="button" style={BTN} disabled={probeBusy} onClick={() => void probe(selectedApp)}>
            {probeBusy ? "正在检测连接…" : "检测连接"}
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="sf-dab-root" aria-label="设备与 Agent">
      <style>{BOARD_CSS}</style>

      <div className="sf-dab-space-layout">
        <aside className="sf-dab-spaces" aria-label="设备空间">
          <div className="sf-dab-spaces-head">
            <strong>设备空间</strong>
            <span>{`${devices.length} 台`}</span>
          </div>
          <div className="sf-dab-space-list" role="group" aria-label="选择设备空间">
            {devices.map((device) => {
              const active = device.deviceId === selectedDeviceId;
              return (
                <button
                  key={device.deviceId}
                  type="button"
                  className="sf-dab-space"
                  aria-pressed={active}
                  onClick={() => selectDevice(device.deviceId)}
                >
                  <span className="sf-dab-space-dot" data-state={device.onlineState} aria-hidden="true" />
                  <span className="sf-dab-space-name">{device.label}</span>
                  <span className="sf-dab-space-meta">{`${device.isLocal ? "本机" : "远端"} · ${device.statusLabel}`}</span>
                </button>
              );
            })}
          </div>
          <SfButton
            variant="primary"
            size="sm"
            icon={<SfPlusIcon />}
            onClick={() => {
              setConfigInitialTab("add");
              setConfigLocationOpen(false);
              setConfigOpen(true);
            }}
          >
            添加设备
          </SfButton>
        </aside>

        <div className="sf-dab-space-main">
          <div className="sf-dab-card sf-dab-top" style={CARD}>
            <div style={{ display: "flex", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 240px", minWidth: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong style={{ fontSize: "var(--sf-font-title, 18px)", lineHeight: "var(--sf-leading-title, 24px)" }}>
                    {currentDevice?.label ?? currentDeviceLabel}
                  </strong>
                  <span
                    className="sf-dab-chip"
                    data-tone={currentDevice?.onlineState === "online" ? "ok" : currentDevice?.onlineState === "unverified" ? "warn" : "muted"}
                  >
                    {currentDevice?.statusLabel ?? (selectedDeviceId === "local" ? "在线" : "离线")}
                  </span>
                  <span style={HINT}>
                    {currentDevice?.isLocal
                      ? "这台电脑 · SuperFish 所在机器"
                      : [currentStation?.host, currentStation?.sshUser].filter(Boolean).join(" · ") || "远端设备"}
                  </span>
                </div>
                {currentDevice?.detail && <p style={HINT}>{currentDevice.detail}</p>}
              </div>
              <div style={ROW}>
                <SfButton size="sm" icon={<SfRefreshIcon />} loading={catalogLoading} onClick={() => void refreshAll()}>
                  刷新
                </SfButton>
                <SfButton size="sm" variant="primary" loading={probeBusy} onClick={() => void probe()}>
                  检测全部
                </SfButton>
                <SfButton
                  size="sm"
                  onClick={() => {
                    setConfigInitialTab("current");
                    setConfigLocationOpen(false);
                    setConfigOpen(true);
                  }}
                >
                  设备设置
                </SfButton>
              </div>
            </div>
            {stationsError && <p style={HINT}>{`远端设备列表读取失败：${stationsError}（本机仍可正常使用）`}</p>}
            {sessionsError && <p role="alert" style={HINT}>{`会话列表读取失败：${sessionsError}`}</p>}
          </div>

          {selectedDeviceId === "local" && (
            <div className="sf-dab-card" data-setting-anchor="probe-runtime" style={CARD}>
              <details>
                <summary style={F15}>本机诊断（运行环境）</summary>
                <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                  <div style={ROW}>
                    <SfButton
                      size="sm"
                      loading={runtimeBusy}
                      onClick={() => void probeRuntime()}
                    >
                      {runtimeBusy ? "正在探测本机运行环境…" : "探测本机运行环境"}
                    </SfButton>
                  </div>
                  {runtimeError && <p role="alert" style={WARN}>{`读取本机运行环境失败：${runtimeError}`}</p>}
                  {envError && <p role="alert" style={WARN}>{`探测本机运行环境失败：${envError}`}</p>}
                  {env ? (
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse" }}>
                        <thead>
                          <tr>
                            <th style={{ textAlign: "left", padding: "4px 6px" }}>运行时</th>
                            <th style={{ textAlign: "left", padding: "4px 6px" }}>版本</th>
                            <th style={{ textAlign: "left", padding: "4px 6px" }}>状态</th>
                          </tr>
                        </thead>
                        <tbody>
                          {env.items.map((envItem) => (
                            <tr key={envItem.id}>
                              <td style={{ padding: "4px 6px" }}>{envItem.name}</td>
                              <td style={{ padding: "4px 6px" }}>{envItem.available ? String(envItem.version ?? "已检测") : "—"}</td>
                              <td style={{ padding: "4px 6px" }}>{envItem.available ? "可用" : "未检测到"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      {env.missingCount > 0 && <p style={HINT}>{`未检测到 ${env.missingCount} 项，可按需补齐后再探测。`}</p>}
                    </div>
                  ) : (
                    <p style={HINT}>{runtimeBusy ? "正在探测本机运行环境…" : "点击「探测本机运行环境」可查看 Node、Python、Git 等运行时版本。"}</p>
                  )}
                </div>
              </details>
            </div>
          )}

          <div className="sf-dab-agents" data-setting-anchor="probe-agents" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <strong style={F16}>{`${currentDeviceLabel} 的 Agent`}</strong>
              <span style={HINT}>先选择设备空间，再在右侧查看并配置 Agent。</span>
            </div>
            {probeError && <div role="alert" style={WARN}>{probeError}</div>}
            {catalogError && <div role="alert" style={WARN}>{`读取 Agent 列表失败：${catalogError}`}</div>}

            <div className="sf-dab-layout">
              <div className="sf-dab-list" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {!catalogLoaded && catalogLoading && <p style={HINT}>正在读取已有探测结果…</p>}
                {!catalogLoaded && !catalogLoading && activeCatalog === null && <p style={HINT}>尚未读取到探测结果，点击「检测全部」获取。</p>}
                {activeCatalog !== null && buckets.all.map((it) => renderAgentRow(it))}
              </div>
              <div className="sf-dab-detail" style={{ ...CARD, minHeight: 200 }}>
                {renderRightPanel(currentItem)}
                {activeCatalog !== null && (
                  <div className="sf-dab-perm">
                    <p style={HINT}>能力栏展示的是探测到的连接证据，不是权限开关；权限按主体与作用域授权，不按设备授权。</p>
                    {props.onOpenSecurity && (
                      <SfButton size="sm" variant="ghost" onClick={() => props.onOpenSecurity?.()}>
                        权限与审计
                      </SfButton>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <DeviceConfigDialog
        open={configOpen}
        initialDeviceId={selectedDeviceId}
        initialTab={configInitialTab}
        initialLocationOpen={configLocationOpen}
        initialLocationApp={configLocationApp}
        onClose={() => {
          setConfigOpen(false);
          setConfigLocationOpen(false);
        }}
        onDevicesChanged={(preferredDeviceId) => {
          const next = preferredDeviceId && preferredDeviceId.trim().length > 0 ? preferredDeviceId : selectedDeviceRef.current;
          selectedDeviceRef.current = next;
          clearCatalog();
          setSelectedDeviceId(next);
          void refreshAll(next);
        }}
      />
    </section>
  );
}

export default DeviceAgentBoard;
