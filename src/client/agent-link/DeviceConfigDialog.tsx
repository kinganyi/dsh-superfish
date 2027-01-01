/**
 * 配置设备弹窗：合并设备连接与连接新设备（IM Webhook 外发不在本弹窗内）。
 *
 * - 基于 SfDialog（portal 挂载 + 固定底部操作栏），不遮挡宿主右上角窗体控制区；
 * - 打开只发 GET（/stations、catalog）；连接测试、位置校验、移除与添加全部只由显式点击触发；
 * - 新建设备只有真实握手探测通过才保留；探测失败自动清理未完成节点，清理失败如实告知；
 *   已存在设备重测失败只如实报告、保留原记录；
 * - 本机位置校验严格复用 checkSavedLocationVerdict，HTTP 200 不等于已保存。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfInput } from "../components/ui/SfInput.tsx";
import { SfSelect } from "../components/ui/SfSelect.tsx";
import { SfTabs } from "../components/ui/SfTabs.tsx";
import {
  LINK_LOCAL_DEVICE,
  getLinkCatalog,
  probeLinkDevice,
  type LinkApp,
  type LinkCatalog,
} from "./api.ts";
import { fetchSuperfish, jsonRequestInit, type StationDto, type StationProbeResultDto } from "../api.ts";
import {
  buildBoardDevices,
  buildLocalAiSetupPrompt,
  buildRemoteAiSetupPrompt,
  checkSavedLocationVerdict,
  friendlyLocationErrorMessage,
  normalizeLocationExecutableInput,
  stripWrappingQuotes,
  type LocationCandidate,
} from "./device-board-model.ts";

export interface DeviceConfigDialogProps {
  open: boolean;
  initialDeviceId?: string;
  initialTab?: "current" | "add";
  onClose: () => void;
  onDevicesChanged?: (preferredDeviceId?: string) => void;
  /** 可选：打开时直接展开本机位置校正区（看板未识别应用快捷入口使用）。 */
  initialLocationOpen?: boolean;
  initialLocationApp?: LinkApp;
}

const F15: CSSProperties = { fontSize: 15 };
const F16: CSSProperties = { fontSize: 16 };
const HINT: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ink-2, #5b6070)" };
const WARN: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-danger, #b42318)" };
const OK: CSSProperties = { fontSize: 15, margin: 0, color: "var(--sf-ok, #0f7350)" };
const BORDER = "var(--sf-border, #d7dae2)";
const CARD: CSSProperties = {
  border: `1px solid ${BORDER}`,
  borderRadius: 10,
  padding: 10,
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
  background: "var(--sf-surface-subtle, #f7f8fa)",
  maxHeight: 200,
  overflow: "auto",
  fontFamily: "var(--sf-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)",
};

const DIALOG_CSS = `
.sf-dcd-root { display:flex; flex-direction:column; gap:12px; min-width:0; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink); }
.sf-dcd-root .sf-dcd-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap:10px; }
.sf-dcd-root .sf-dcd-cards { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(280px, 100%), 1fr)); gap:12px; align-items:start; }
`;

const LOCATION_APP_OPTIONS: ReadonlyArray<{ readonly app: LinkApp; readonly label: string }> = [
  { app: "dsh", label: "DeepSeek Harness" },
  { app: "chatgpt", label: "ChatGPT" },
  { app: "codex", label: "ChatGPT · 包内 Codex" },
  { app: "antigravity", label: "Antigravity" },
  { app: "workbuddy", label: "WorkBuddy" },
  { app: "zcode", label: "ZCode" },
];

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return "操作未完成，请稍后重试";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 与服务端探测结果同形的目录校验（仅接受 entries 为带 app 字段对象的目录）。 */
function validCatalogShape(value: unknown): LinkCatalog | null {
  if (!isRecord(value)) return null;
  const entries = (value as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) return null;
  if (!entries.every((item) => isRecord(item) && typeof item.app === "string")) return null;
  return value as unknown as LinkCatalog;
}

export function DeviceConfigDialog(props: DeviceConfigDialogProps): ReactNode {
  const { open, initialDeviceId, initialTab, initialLocationOpen, initialLocationApp } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const aliveRef = useRef(true);
  const busyRef = useRef(false);
  const testingRef = useRef(false);
  const addSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  /** 运行令牌所有权：只有当前令牌持有者才能清锁，迟到旧任务绝不误清新一轮操作的锁。 */
  const activeOpTokenRef = useRef<object | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [tab, setTab] = useState<"current" | "add">("current");
  const [busy, setBusy] = useState(false);
  const [stations, setStations] = useState<readonly StationDto[] | null>(null);
  const [stationsError, setStationsError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(LINK_LOCAL_DEVICE);

  // 本机探测与位置校正
  const [localProbeBusy, setLocalProbeBusy] = useState(false);
  const [localProbeNotice, setLocalProbeNotice] = useState<string | null>(null);
  const [localProbeError, setLocalProbeError] = useState<string | null>(null);
  const [locOpen, setLocOpen] = useState(false);
  const [locApp, setLocApp] = useState<LinkApp>("dsh");
  const [locExec, setLocExec] = useState("");
  const [locData, setLocData] = useState("");
  const [locError, setLocError] = useState<string | null>(null);
  const [locNotice, setLocNotice] = useState<string | null>(null);
  const [locBusy, setLocBusy] = useState(false);

  // 远端设备
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteNotice, setRemoteNotice] = useState<string | null>(null);
  const [removeConfirm, setRemoveConfirm] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removeNotice, setRemoveNotice] = useState<string | null>(null);

  // 连接新设备 · 手动
  const [addMode, setAddMode] = useState<"manual" | "ai">("manual");
  const [addState, setAddState] = useState<"idle" | "testing" | "passed" | "failed">("idle");
  const [addError, setAddError] = useState<string | null>(null);
  const [addNotice, setAddNotice] = useState<string | null>(null);
  const [addedNodeId, setAddedNodeId] = useState<string | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [hostInput, setHostInput] = useState("");
  const [sshUserInput, setSshUserInput] = useState("");
  const [portInput, setPortInput] = useState("22");
  const [workDirInput, setWorkDirInput] = useState("");

  // 复制反馈
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);

  const clearCopyTimer = (): void => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const beginOp = (markTesting: boolean): object => {
    const tok = {};
    activeOpTokenRef.current = tok;
    busyRef.current = true;
    if (markTesting) testingRef.current = true;
    return tok;
  };

  /** 仅当前令牌持有者清锁；弹窗已关时不写 UI（但清 ref 让重开即干净）。 */
  const endOp = (tok: object, clearBusyState?: () => void): void => {
    if (activeOpTokenRef.current !== tok) return;
    activeOpTokenRef.current = null;
    busyRef.current = false;
    testingRef.current = false;
    if (aliveRef.current && openRef.current) {
      clearBusyState?.();
      setBusy(false);
    }
  };

  const loadStations = useCallback(async (): Promise<void> => {
    try {
      const res = await fetchSuperfish<StationDto[]>("/stations");
      if (!aliveRef.current || !openRef.current) return;
      if (res.ok) {
        setStations(Array.isArray(res.data) ? res.data : []);
        setStationsError(null);
      } else {
        setStationsError(res.message);
      }
    } catch (error) {
      if (aliveRef.current && openRef.current) setStationsError(errorMessage(error));
    }
  }, []);

  const loadCatalogLocal = useCallback(async (): Promise<void> => {
    try {
      const res = await getLinkCatalog({ deviceId: "local" });
      if (!aliveRef.current || !openRef.current) return;
      if (res.ok && res.data && Array.isArray(res.data.entries)) {
        setCatalog(res.data);
        setCatalogError(null);
      } else if (!res.ok) {
        setCatalogError(res.message);
      }
    } catch (error) {
      if (aliveRef.current && openRef.current) setCatalogError(errorMessage(error));
    }
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      addSeqRef.current++;
      activeOpTokenRef.current = null;
      busyRef.current = false;
      testingRef.current = false;
      clearCopyTimer();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      addSeqRef.current++;
      activeOpTokenRef.current = null;
      busyRef.current = false;
      testingRef.current = false;
      return;
    }
    addSeqRef.current++;
    activeOpTokenRef.current = null;
    busyRef.current = false;
    testingRef.current = false;
    setBusy(false);
    setTab(initialTab === "add" ? "add" : "current");
    setSelectedDeviceId(initialDeviceId ?? LINK_LOCAL_DEVICE);
    setStationsError(null);
    setCatalogError(null);
    setLocalProbeBusy(false);
    setLocalProbeNotice(null);
    setLocalProbeError(null);
    setLocOpen(initialLocationOpen === true);
    setLocApp(initialLocationApp ?? "dsh");
    setLocExec("");
    setLocData("");
    setLocError(null);
    setLocNotice(null);
    setLocBusy(false);
    setRemoteBusy(false);
    setRemoteError(null);
    setRemoteNotice(null);
    setRemoveConfirm(false);
    setRemoveError(null);
    setRemoveNotice(null);
    setAddMode("manual");
    setAddState("idle");
    setAddError(null);
    setAddNotice(null);
    setAddedNodeId(null);
    setNameInput("");
    setHostInput("");
    setSshUserInput("");
    setPortInput("22");
    setWorkDirInput("");
    setCopiedKey(null);
    setCopyError(null);
    clearCopyTimer();
    void loadStations();
    void loadCatalogLocal();
  }, [open, initialTab, initialDeviceId, initialLocationOpen, initialLocationApp, loadStations, loadCatalogLocal]);

  const localPrompt = useMemo(() => buildLocalAiSetupPrompt(), []);
  const remotePrompt = useMemo(() => buildRemoteAiSetupPrompt(), []);

  const devices = useMemo(() => {
    const list = buildBoardDevices(catalog?.devices, stations as unknown as readonly Record<string, unknown>[] | null);
    if (!list.some((device) => device.deviceId === selectedDeviceId)) {
      list.push({
        deviceId: selectedDeviceId,
        label: selectedDeviceId === LINK_LOCAL_DEVICE ? "本机" : selectedDeviceId,
        onlineState: selectedDeviceId === LINK_LOCAL_DEVICE ? "online" : "offline",
        statusLabel: selectedDeviceId === LINK_LOCAL_DEVICE ? "在线" : "离线",
        isLocal: selectedDeviceId === LINK_LOCAL_DEVICE,
      });
    }
    return list;
  }, [catalog, stations, selectedDeviceId]);

  const isLocal = selectedDeviceId === LINK_LOCAL_DEVICE;
  const stationRow = useMemo(
    () => (Array.isArray(stations) ? stations.find((station) => station && station.nodeId === selectedDeviceId) ?? null : null),
    [stations, selectedDeviceId],
  );
  const startupOnlyRemote = !isLocal && !stationRow;
  const selectedDeviceLabel = devices.find((device) => device.deviceId === selectedDeviceId)?.label ?? selectedDeviceId;

  const copyPrompt = async (key: string, text: string): Promise<void> => {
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
    if (!aliveRef.current || !openRef.current) return;
    clearCopyTimer();
    if (ok) {
      setCopiedKey(key);
      setCopyError(null);
    } else {
      setCopiedKey(null);
      setCopyError("复制失败，请手动选中文字复制");
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!aliveRef.current || !openRef.current) return;
      setCopiedKey(null);
      setCopyError(null);
    }, 4000);
  };

  const probeLocalApps = async (): Promise<void> => {
    if (busyRef.current) return;
    const tok = beginOp(false);
    const opAlive = (): boolean => aliveRef.current && openRef.current && activeOpTokenRef.current === tok;
    setBusy(true);
    setLocalProbeBusy(true);
    setLocalProbeError(null);
    setLocalProbeNotice(null);
    try {
      const res = await probeLinkDevice({ deviceId: "local" });
      if (!opAlive()) return;
      if (!res.ok) {
        setLocalProbeError(`探测本机应用失败：${res.message}`);
        return;
      }
      if (!res.data || !Array.isArray(res.data.entries)) {
        setLocalProbeError("探测本机应用失败：返回的探测结果格式无效");
        return;
      }
      setCatalog(res.data);
      setLocalProbeNotice("本机探测已完成，结果已更新；探测结果不会自动保存绑定。");
    } catch (error) {
      if (opAlive()) setLocalProbeError(`探测本机应用失败：${errorMessage(error)}`);
    } finally {
      endOp(tok, () => setLocalProbeBusy(false));
    }
  };

  const saveLocation = async (): Promise<void> => {
    const channelPromptOnly = locApp === "workbuddy" || locApp === "zcode";
    const executable = channelPromptOnly ? "" : normalizeLocationExecutableInput(locExec, locApp);
    const dataDir = stripWrappingQuotes(locData);
    if (!executable && !dataDir) {
      setLocError(channelPromptOnly
        ? "该应用通过「设备与 Agent」页的接入提示词自动完成连接配置，无需填写程序位置；如需校正数据目录请填写数据目录后再校验。"
        : "请至少填写程序位置或数据目录中的一项后再校验。");
      return;
    }
    if (busyRef.current) return;
    const option = LOCATION_APP_OPTIONS.find((item) => item.app === locApp) ?? LOCATION_APP_OPTIONS[0]!;
    const candidate: LocationCandidate = {
      app: locApp,
      label: option.label,
      deviceId: "local",
      executable,
      dataDir,
    };
    const tok = beginOp(false);
    const opAlive = (): boolean => aliveRef.current && openRef.current && activeOpTokenRef.current === tok;
    setBusy(true);
    setLocBusy(true);
    setLocError(null);
    setLocNotice(null);
    try {
      const res = await probeLinkDevice({
        deviceId: "local",
        app: candidate.app,
        ...(executable ? { executable } : {}),
        ...(dataDir ? { dataDir } : {}),
      });
      if (!opAlive()) return;
      if (!res.ok) {
        setLocError(friendlyLocationErrorMessage(res.message));
        return;
      }
      const verdict = checkSavedLocationVerdict(candidate, res.data);
      if (!verdict.ok) {
        if (verdict.applyResponseCatalog) {
          const reported = validCatalogShape(res.data);
          if (reported) setCatalog(reported);
        }
        setLocError(friendlyLocationErrorMessage(verdict.message));
        return;
      }
      const nextCatalog = validCatalogShape(res.data);
      if (!nextCatalog) {
        setLocError(friendlyLocationErrorMessage("本机位置校验未通过：返回的探测结果格式无效，未确认已保存。"));
        return;
      }
      setCatalog(nextCatalog);
      if (executable) setLocExec((current) => (normalizeLocationExecutableInput(current, candidate.app) === executable ? "" : current));
      if (dataDir) setLocData((current) => (stripWrappingQuotes(current) === dataDir ? "" : current));
      setLocNotice("已校验并保存位置");
    } catch (error) {
      if (opAlive()) setLocError(friendlyLocationErrorMessage(errorMessage(error)));
    } finally {
      endOp(tok, () => setLocBusy(false));
    }
  };

  const probeStation = async (): Promise<void> => {
    const nodeId = selectedDeviceId;
    if (!nodeId || isLocal || busyRef.current) return;
    const tok = beginOp(false);
    const opAlive = (): boolean => aliveRef.current && openRef.current && activeOpTokenRef.current === tok;
    setBusy(true);
    setRemoteBusy(true);
    setRemoteError(null);
    setRemoteNotice(null);
    try {
      const res = await fetchSuperfish<StationProbeResultDto>(
        `/stations/${encodeURIComponent(nodeId)}/probe`,
        { ...jsonRequestInit({}), timeoutMs: 150000 },
      );
      if (!opAlive()) return;
      if (!res.ok) {
        setRemoteError(`连接测试未通过：${res.message}`);
        return;
      }
      const status = res.data?.status ?? "unknown";
      const detail = (res.data?.detail || "").trim();
      if (status !== "ready") {
        setRemoteError(`连接测试未通过：${detail || status}`);
        return;
      }
      try {
        const linkRes = await probeLinkDevice({ deviceId: nodeId });
        if (!opAlive()) return;
        if (linkRes.ok) {
          setRemoteNotice(`连接测试已通过${detail ? `：${detail}` : ""}`);
          void loadStations();
          void loadCatalogLocal();
        } else {
          setRemoteError(`设备连接已就绪，但读取 Agent 列表失败：${linkRes.message}`);
        }
      } catch (error) {
        if (opAlive()) setRemoteError(`设备连接已就绪，但读取 Agent 列表失败：${errorMessage(error)}`);
      }
    } catch (error) {
      if (opAlive()) setRemoteError(`连接测试未通过：${errorMessage(error)}`);
    } finally {
      endOp(tok, () => setRemoteBusy(false));
    }
  };

  const confirmRemove = async (): Promise<void> => {
    const nodeId = selectedDeviceId;
    if (!nodeId || isLocal || !stationRow || busyRef.current) return;
    const tok = beginOp(false);
    const opAlive = (): boolean => aliveRef.current && openRef.current && activeOpTokenRef.current === tok;
    setBusy(true);
    setRemoteBusy(true);
    setRemoveError(null);
    setRemoveNotice(null);
    try {
      const res = await fetchSuperfish<unknown>(
        `/stations/${encodeURIComponent(nodeId)}`,
        jsonRequestInit({}, "DELETE"),
      );
      if (!opAlive()) return;
      if (!res.ok) {
        setRemoveError(res.message);
        return;
      }
      setRemoveConfirm(false);
      setSelectedDeviceId(LINK_LOCAL_DEVICE);
      await Promise.all([loadStations(), loadCatalogLocal()]);
      if (!opAlive()) return;
      setRemoveNotice("已移除这台设备");
      propsRef.current.onDevicesChanged?.(LINK_LOCAL_DEVICE);
    } catch (error) {
      if (opAlive()) setRemoveError(errorMessage(error));
    } finally {
      endOp(tok, () => setRemoteBusy(false));
    }
  };

  const resetAddAttempt = (): void => {
    if (addState === "testing" || addState === "idle") return;
    setAddState("idle");
    setAddError(null);
    setAddNotice(null);
    setAddedNodeId(null);
  };

  const testAndAdd = async (): Promise<void> => {
    if (testingRef.current) return;
    const host = hostInput.trim();
    const sshUser = sshUserInput.trim();
    const portRaw = portInput.trim();
    const portNum = Number(portRaw);
    const name = nameInput.trim();
    const workDir = workDirInput.trim();
    if (host.length === 0) {
      setAddState("failed");
      setAddError("请填写设备主机地址");
      return;
    }
    if (sshUser.length === 0) {
      setAddState("failed");
      setAddError("请填写设备登录用户名");
      return;
    }
    if (!/^\d+$/.test(portRaw) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setAddState("failed");
      setAddError("SSH 端口需为 1 到 65535 之间的整数");
      return;
    }
    if (addState === "passed") return;

    const tok = beginOp(true);
    const seq = ++addSeqRef.current;
    const alive = (): boolean =>
      aliveRef.current && openRef.current && seq === addSeqRef.current && activeOpTokenRef.current === tok;
    setBusy(true);
    setAddState("testing");
    setAddError(null);
    setAddNotice(null);
    setAddedNodeId(null);

    let createdNodeId = "";
    let keepDevice = false;
    let outcome: { kind: "failed"; detail: string } | { kind: "error"; message: string } | null = null;
    try {
      const res = await fetchSuperfish<{ readonly nodeId?: string }>(
        "/stations",
        jsonRequestInit({
          name: name || `${sshUser}@${host}`,
          host,
          sshUser,
          port: portNum,
          ...(workDir ? { workDir } : {}),
        }),
      );
      // 即使弹窗已关/已重开：只要服务端已成功创建设备并返回编号就记住，供 finally 回滚清理未验证节点。
      if (res.ok) createdNodeId = typeof res.data?.nodeId === "string" ? res.data.nodeId : "";
      if (!alive()) return;
      if (!res.ok) {
        setAddState("failed");
        setAddError(res.message);
        return;
      }
      if (!createdNodeId) {
        setAddState("failed");
        setAddError("服务未返回设备编号，未完成添加");
        return;
      }
      const probeRes = await fetchSuperfish<StationProbeResultDto>(
        `/stations/${encodeURIComponent(createdNodeId)}/probe`,
        { ...jsonRequestInit({}), timeoutMs: 150000 },
      );
      if (!alive()) return;
      if (probeRes.ok && probeRes.data?.status === "ready") {
        // 握手已通过：从此刻起设备必须保留，后续 Agent 扫描失败也不删除。
        keepDevice = true;
        let message = "";
        try {
          const linkRes = await probeLinkDevice({ deviceId: createdNodeId });
          if (!alive()) return;
          if (linkRes.ok) {
            const entries = Array.isArray(linkRes.data?.entries) ? linkRes.data.entries : [];
            const readyCount = entries.filter((entry) => entry && entry.installed === true).length;
            message = `握手成功并已保留设备；已识别到 ${readyCount} 个可用 Agent（共探测到 ${entries.length} 项）`;
          } else {
            message = `设备连接已打通并已保留；设备内 Agent 扫描暂未返回结果：${linkRes.message}，可稍后在设备页点「探测」重试`;
          }
        } catch (error) {
          if (!alive()) return;
          message = `设备连接已打通并已保留；设备内 Agent 扫描暂未返回结果：${errorMessage(error)}，可稍后在设备页点「探测」重试`;
        }
        if (!alive()) return;
        setAddedNodeId(createdNodeId);
        setAddNotice(message);
        setAddState("passed");
        setAddError(null);
        void loadStations();
        void loadCatalogLocal();
        return;
      }
      outcome = {
        kind: "failed",
        detail: probeRes.ok
          ? ((probeRes.data?.detail || "").trim() || (probeRes.data?.status ?? "unknown"))
          : probeRes.message,
      };
    } catch (error) {
      if (alive()) outcome = { kind: "error", message: errorMessage(error) };
    } finally {
      // 回滚与 UI 存活解耦：节点已创建但握手未通过（含失败 return、抛异常、关窗/重开导致不 alive）一律 best-effort 清理。
      let rollbackOk: boolean | null = null;
      if (createdNodeId && !keepDevice) {
        try {
          const delRes = await fetchSuperfish<unknown>(
            `/stations/${encodeURIComponent(createdNodeId)}`,
            jsonRequestInit({}, "DELETE"),
          );
          rollbackOk = delRes.ok;
        } catch {
          rollbackOk = false;
        }
      }
      // 只有在本次任务仍是当前令牌持有者、弹窗仍开且未重开时才写失败 UI（关窗后静默清理）。
      if (alive() && outcome) {
        if (outcome.kind === "failed") {
          if (rollbackOk === true) {
            setAddError(`连接未通过：${outcome.detail}。未保留该设备（已自动清理未完成节点），请检查网络、SSH 密钥或服务状态后重试。`);
          } else if (rollbackOk === false) {
            setAddError(`连接未通过：${outcome.detail}。自动清理未完成节点失败，服务端可能残留离线节点（编号 ${createdNodeId}），请到「当前设备配置」中手动移除。`);
          } else {
            setAddError(`连接未通过：${outcome.detail}。`);
          }
          setAddState("failed");
        } else {
          let message = outcome.message;
          if (createdNodeId && rollbackOk === true) {
            message = `${message}。未保留该设备（已自动清理未完成节点）。`;
          } else if (createdNodeId && rollbackOk === false) {
            message = `${message}。自动清理未完成节点失败，服务端可能残留离线节点（编号 ${createdNodeId}），请到「当前设备配置」中手动移除。`;
          }
          setAddError(message);
          setAddState("failed");
        }
      }
      endOp(tok);
    }
  };

  const finishAdd = (): void => {
    if (busyRef.current) return;
    const preferred = addedNodeId ?? undefined;
    propsRef.current.onDevicesChanged?.(preferred);
    propsRef.current.onClose();
  };

  const handleClose = (): void => {
    if (busyRef.current) return;
    propsRef.current.onClose();
  };

  const locationExecHidden = locApp === "workbuddy" || locApp === "zcode";
  const canSaveLocation = !busy && ((!locationExecHidden && locExec.trim().length > 0) || locData.trim().length > 0);

  const footer = (
    <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, width: "100%" }}>
      <SfButton disabled={busy} onClick={handleClose}>关闭</SfButton>
      {tab === "add" && addMode === "manual" && addState === "passed" && (
        <SfButton variant="primary" disabled={busy} onClick={finishAdd}>完成并选择这台设备</SfButton>
      )}
    </div>
  );

  return (
    <SfDialog
      open={open}
      title={tab === "add" ? "添加设备" : "设备设置"}
      width={860}
      layoutKind="editor"
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      dismissOnBackdrop={false}
      onRequestClose={() => (busyRef.current ? false : true)}
      onClose={() => propsRef.current.onClose()}
      footer={footer}
    >
      <div className="sf-dcd-root">
        <style>{DIALOG_CSS}</style>

        <SfTabs
          tabs={[
            { id: "current", label: "设备设置", disabled: busy },
            { id: "add", label: "添加设备", disabled: busy },
          ]}
          activeId={tab}
          onChange={(id) => setTab(id === "add" ? "add" : "current")}
          variant="pill"
          ariaLabel="设备配置"
        />

        {tab === "current" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={HINT}>{`设备空间：${selectedDeviceLabel}（${devices.find((device) => device.deviceId === selectedDeviceId)?.statusLabel ?? (isLocal ? "在线" : "离线")}）。切换空间请回到左侧设备列表。`}</p>
            {stationsError && <p style={HINT}>{`读取远端设备列表失败：${stationsError}`}</p>}
            {catalogError && <p style={HINT}>{`读取本机探测结果失败：${catalogError}`}</p>}

            {isLocal ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={CARD}>
                  <strong style={F15}>本机设备</strong>
                  <p style={HINT}>在「添加设备」里添加的远端设备会出现在左侧设备空间；本机可重新探测应用并校正程序位置。</p>
                  <div style={ROW}>
                    <SfButton disabled={busy} loading={localProbeBusy} onClick={() => void probeLocalApps()}>
                      {localProbeBusy ? "正在探测本机应用…" : "重新探测本机应用"}
                    </SfButton>
                  </div>
                  {localProbeError && <div role="alert" style={WARN}>{localProbeError}</div>}
                  {localProbeNotice && <p role="status" style={OK}>{localProbeNotice}</p>}
                </div>

                <details
                  style={CARD}
                  open={locOpen}
                  onToggle={(event) => setLocOpen((event.currentTarget as HTMLDetailsElement).open)}
                >
                  <summary style={{ ...F15, fontWeight: 600, cursor: "pointer" }}>校正本机程序位置（可选）</summary>
                  <p style={HINT}>只提交给本机可信驱动校验，校验通过才会保存；程序位置或数据目录至少填写一项，留空的项不会提交。</p>
                  <div className="sf-dcd-grid">
                    <div style={FIELD}>
                      <span style={F15}>本机应用</span>
                      <SfSelect
                        ariaLabel="本机应用"
                        value={locApp}
                        disabled={busy}
                        options={LOCATION_APP_OPTIONS.map((option) => ({ value: option.app, label: option.label }))}
                        onChange={(next) => { setLocApp(next); setLocError(null); setLocNotice(null); }}
                      />
                    </div>
                    {locationExecHidden ? (
                      <div style={FIELD}>
                        <span style={F15}>程序位置</span>
                        <p style={HINT}>该应用通过「设备与 Agent」页的接入提示词自动完成连接配置，无需手填 .exe 程序路径（本机连接通道也不接受手输程序路径）。</p>
                      </div>
                    ) : (
                      <label style={FIELD}>
                        <span style={F15}>程序位置</span>
                        <SfInput
                          type="text"
                          aria-label="程序位置"
                          value={locExec}
                          disabled={busy}
                          placeholder="例如 C:\Apps\App\app.exe"
                          onChange={(event) => { setLocExec(event.target.value); setLocError(null); setLocNotice(null); }}
                          onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
                        />
                      </label>
                    )}
                    <label style={FIELD}>
                      <span style={F15}>数据目录</span>
                      <SfInput
                        type="text"
                        aria-label="数据目录"
                        value={locData}
                        disabled={busy}
                        placeholder="例如 C:\Demo\AppData\App"
                        onChange={(event) => { setLocData(event.target.value); setLocError(null); setLocNotice(null); }}
                        onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
                      />
                    </label>
                  </div>
                  <div style={ROW}>
                    <SfButton
                      loading={locBusy}
                      disabled={!canSaveLocation || busy}
                      onClick={() => void saveLocation()}
                    >
                      {locBusy ? "正在校验并保存…" : "校验并保存位置"}
                    </SfButton>
                  </div>
                  {locError && <div role="alert" style={WARN}>{locError}</div>}
                  {locNotice && <p role="status" style={OK}>{locNotice}</p>}
                </details>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={CARD}>
                  <strong style={F15}>{`远端设备：${stationRow?.name ?? selectedDeviceLabel}`}</strong>
                  {stationRow ? (
                    <>
                      <p style={F15}>{`主机：${stationRow.host}`}</p>
                      <p style={F15}>{`SSH 用户名：${stationRow.sshUser}`}</p>
                      <p style={F15}>{`端口：${stationRow.port ?? 22}`}</p>
                      <p style={F15}>{`最近探测状态：${stationRow.lastProbeStatus ?? "unknown"}`}</p>
                      <p style={F15}>{`最近探测时间：${stationRow.lastProbeAt ?? "暂无记录"}`}</p>
                      <div style={ROW}>
                        <SfButton loading={remoteBusy} disabled={busy} onClick={() => void probeStation()}>
                          {remoteBusy ? "正在测试连接…" : "重新测试连接"}
                        </SfButton>
                      </div>
                      {remoteError && <div role="alert" style={WARN}>{remoteError}</div>}
                      {remoteNotice && <p role="status" style={OK}>{remoteNotice}</p>}
                    </>
                  ) : (
                    <>
                      <p style={F15}>该设备来自启动配置注入，需修改对应配置来源才能移除。</p>
                      <p style={HINT}>当前无法在设备列表中移除它；可回到对应的配置文件调整。</p>
                    </>
                  )}
                </div>

                <div style={CARD}>
                  <strong style={F15}>移除这台设备</strong>
                  <p style={HINT}>已有的远端设备重测失败只如实报告、保留记录；确认移除后不再作为可选设备，历史记录保留。</p>
                  {!removeConfirm ? (
                    <div style={ROW}>
                      <SfButton
                        disabled={busy || startupOnlyRemote}
                        onClick={() => { setRemoveConfirm(true); setRemoveError(null); setRemoveNotice(null); }}
                      >
                        移除这台设备
                      </SfButton>
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <p style={F15}>{`确认移除 ${selectedDeviceLabel}？移除后不再作为可选设备，历史记录保留。`}</p>
                      <div style={ROW}>
                        <SfButton variant="danger" loading={remoteBusy} disabled={busy} onClick={() => void confirmRemove()}>
                          {remoteBusy ? "正在移除…" : "确认移除"}
                        </SfButton>
                        <SfButton disabled={busy} onClick={() => setRemoveConfirm(false)}>取消</SfButton>
                      </div>
                    </div>
                  )}
                  {removeError && <div role="alert" style={WARN}>{`移除失败：${removeError}`}</div>}
                  {removeNotice && <p role="status" style={OK}>{removeNotice}</p>}
                </div>
              </div>
            )}
            {!busy && null}
          </div>
        )}

        {tab === "add" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={ROW}>
              <SfButton
                variant={addMode === "manual" ? "primary" : "secondary"}
                aria-pressed={addMode === "manual"}
                disabled={addState === "testing"}
                onClick={() => setAddMode("manual")}
              >
                手动填写连接
              </SfButton>
              <SfButton
                variant={addMode === "ai" ? "primary" : "secondary"}
                aria-pressed={addMode === "ai"}
                disabled={addState === "testing"}
                onClick={() => setAddMode("ai")}
              >
                复制提示词让 AI 帮我配
              </SfButton>
            </div>

            {addMode === "manual" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="sf-dcd-grid">
                  <label style={FIELD}>
                    <span style={F15}>设备名称（可选）</span>
                    <SfInput
                      type="text"
                      aria-label="设备名称"
                      value={nameInput}
                      disabled={addState === "testing"}
                      placeholder="不填则自动用 用户名@主机 命名"
                      onChange={(event) => { setNameInput(event.target.value); resetAddAttempt(); }}
                    />
                  </label>
                  <label style={FIELD}>
                    <span style={F15}>主机地址/IP</span>
                    <SfInput
                      type="text"
                      aria-label="设备主机地址"
                      value={hostInput}
                      disabled={addState === "testing"}
                      placeholder="例如 192.168.1.10"
                      onChange={(event) => { setHostInput(event.target.value); resetAddAttempt(); }}
                    />
                  </label>
                  <label style={FIELD}>
                    <span style={F15}>登录用户名</span>
                    <SfInput
                      type="text"
                      aria-label="设备登录用户名"
                      value={sshUserInput}
                      disabled={addState === "testing"}
                      placeholder="例如 devuser"
                      onChange={(event) => { setSshUserInput(event.target.value); resetAddAttempt(); }}
                    />
                  </label>
                  <label style={FIELD}>
                    <span style={F15}>SSH 端口</span>
                    <SfInput
                      type="text"
                      inputMode="numeric"
                      aria-label="设备 SSH 端口"
                      value={portInput}
                      disabled={addState === "testing"}
                      onChange={(event) => { setPortInput(event.target.value); resetAddAttempt(); }}
                    />
                  </label>
                  <label style={FIELD}>
                    <span style={F15}>工作目录（可选）</span>
                    <SfInput
                      type="text"
                      aria-label="设备工作目录"
                      value={workDirInput}
                      disabled={addState === "testing"}
                      placeholder="可选，远端工作目录绝对路径"
                      onChange={(event) => { setWorkDirInput(event.target.value); resetAddAttempt(); }}
                    />
                  </label>
                </div>
                <p style={HINT}>通过本机已配置的 SSH 密钥/凭据连接；不在此页面填写或保存密码。只有真实握手探测通过，设备才会保留下来。</p>
                {addState !== "passed" && (
                  <div style={ROW}>
                    <SfButton
                      variant="primary"
                      loading={addState === "testing"}
                      disabled={addState === "testing" || busy}
                      onClick={() => void testAndAdd()}
                    >
                      {addState === "testing" ? "正在握手并探测…" : addState === "failed" ? "重试测试连接" : "测试并添加设备"}
                    </SfButton>
                  </div>
                )}
                {addError && <div role="alert" style={WARN}>{addError}</div>}
                {addState === "passed" && addNotice && <p role="status" style={OK}>{addNotice}</p>}
              </div>
            )}

            {addMode === "ai" && (
              <div className="sf-dcd-cards">
                <div style={CARD}>
                  <strong style={F16}>给本机 AI 的提示词</strong>
                  <p style={HINT}>把这段提示词贴给本机任意 AI，让它按面板流程帮用户排查并接入本机智能体。</p>
                  <pre style={PRE}>{localPrompt}</pre>
                  <div style={ROW}>
                    <SfButton variant="primary" onClick={() => void copyPrompt("local", localPrompt)}>复制提示词</SfButton>
                    {copiedKey === "local" && <span role="status" style={OK}>已复制</span>}
                  </div>
                </div>
                <div style={CARD}>
                  <strong style={F16}>给另一台电脑 AI 的提示词</strong>
                  <p style={HINT}>把这段提示词贴给另一台电脑上的 AI，让它协助检查 OpenSSH 与已安装智能体，再回到本机添加设备。</p>
                  <pre style={PRE}>{remotePrompt}</pre>
                  <div style={ROW}>
                    <SfButton variant="primary" onClick={() => void copyPrompt("remote", remotePrompt)}>复制提示词</SfButton>
                    {copiedKey === "remote" && <span role="status" style={OK}>已复制</span>}
                  </div>
                </div>
                {copyError && <div role="alert" style={WARN}>{copyError}</div>}
              </div>
            )}
          </div>
        )}
      </div>
    </SfDialog>
  );
}

export default DeviceConfigDialog;
