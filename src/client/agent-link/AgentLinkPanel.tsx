/**
 * AgentLinkPanel — advanced continuation controls for one existing session.
 *
 * Mounted in the SuperFish sidebar rail entry ("会话接续") and in project session editors by
 * importing `{ AgentLinkPanel }`. Opening the panel only sends GET /catalog and GET /binding;
 * every POST below is behind an explicit user action. No form element is rendered, so embedding
 * this panel inside another form can never submit a draft or role-binding form by accident.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Stamp } from "../atelier/Print.tsx";
import {
  LINK_APP_DEFINITIONS,
  LINK_EVIDENCE_LABEL,
  LINK_EVIDENCE_REASON,
  LINK_LOCAL_DEVICE,
  LINK_MODE_LABEL,
  LINK_TIER_LABEL,
  LINK_TIER_ORDER,
  bindLink,
  clearLink,
  findLinkTargets,
  getLinkBinding,
  getLinkCatalog,
  linkAccountAssurance,
  linkAccountNeedsConfirmation,
  linkAppDisplayName,
  linkBindingStatusView,
  linkCapabilityNotes,
  linkEntryForApp,
  linkInitialSelection,
  linkRecommended,
  linkTierGuidance,
  linkTierEvidence,
  observeLink,
  probeLinkDevice,
  probeSessionBridge,
  requestWorkbuddyPairing,
  requestSessionBridgeGuide,
  resetSessionBridge,
  sendSessionBridgeTask,
  shortLinkPath,
  unbindLink,
  type LinkApp,
  type LinkBindInput,
  type LinkBinding,
  type LinkCatalog,
  type LinkDevice,
  type LinkDeviceOnlineState,
  type LinkEntry,
  type LinkMode,
  type LinkSessionBridgeGuide,
  type LinkSessionBridgeSendResult,
  type LinkSessionBridgeState,
  type LinkTarget,
  type LinkTier,
  type LinkTurn,
  type LinkWorkbuddyPairing,
} from "./api.ts";
import {
  SUPERFISH_AGENT_LINK_SPECTATE_EVENT,
  type SuperfishAgentLinkSpectateDetail,
} from "../spectate/index.tsx";

export const AGENT_LINK_PANEL_CSS = `
.sfal-panel {
  --sfal-layer: var(--sfr-layer, var(--sf-surface, var(--dsw-alias-bg-layer-1, light-dark(#ffffff, #1b2127))));
  --sfal-line: var(--sfr-line, var(--sf-border, var(--dsw-alias-border-l1, light-dark(#dce3e6, #333e47))));
  --sfal-field: var(--sfr-field, var(--sf-border-strong, var(--dsw-alias-border-l2, light-dark(#76868f, #6b7f8a))));
  --sfal-ink: var(--sfr-ink, var(--sf-ink, var(--dsw-alias-label-primary, light-dark(#16242c, #edf3f5))));
  --sfal-muted: var(--sfr-muted, var(--sf-ink-2, var(--dsw-alias-label-secondary, light-dark(#40515d, #c1cdd3))));
  --sfal-brand: var(--sfr-brand, var(--sf-zone-accent, var(--sf-btn-primary-bg, var(--dsw-alias-brand-primary, light-dark(#075c63, #73dfcc)))));
  --sfal-soft: var(--sfr-soft, var(--sf-zone-soft, var(--sf-surface-well, light-dark(#edf3f4, #29343b))));
  --sfal-error: var(--sfr-error, var(--sf-danger, var(--dsw-alias-state-error-primary, light-dark(#ba392e, #ff9391))));
  --sfal-warn: var(--sfr-warn, var(--sf-warn, var(--dsw-alias-state-warn-primary, light-dark(#985400, #ffc26f))));
  --sfal-success: var(--sfr-success, var(--sf-ok, var(--dsw-alias-state-success-primary, light-dark(#067858, #62deaf))));
  display:flex; flex-direction:column; gap:10px; min-width:0; width:100%;
  color:var(--sfal-ink); font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size:15px; line-height:1.55; overflow-wrap:anywhere;
}
.sfal-panel *, .sfal-panel *::before, .sfal-panel *::after { box-sizing:border-box; }
.sfal-panel h3, .sfal-panel h4, .sfal-panel p { margin:0; }
.sfal-panel h3 { font-size:17px; line-height:1.4; font-weight:700; color:var(--sfal-ink); }
.sfal-panel h4 { font-size:16px; line-height:1.45; font-weight:600; color:var(--sfal-ink); }
.sfal-panel :is(p, li, dt, dd, span, label, legend, button, input, select, code, strong) { font-size:15px; line-height:1.55; }
.sfal-panel code { font-family:var(--sf-font-mono, ui-monospace, Menlo, Consolas, monospace); word-break:break-all; }
.sfal-head { display:flex; flex-direction:column; gap:4px; padding-bottom:8px; border-bottom:1px solid var(--sfal-line); }
.sfal-card { border:1px solid var(--sfal-line); border-radius:8px; padding:12px; background:var(--sfal-layer); display:flex; flex-direction:column; gap:10px; min-width:0; }
.sfal-card-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; min-width:0; }
.sfal-hint { color:var(--sfal-muted); }
.sfal-warn { color:var(--sfal-warn); border-left:3px solid var(--sfal-warn); padding:4px 8px; background:var(--sfal-soft); border-radius:4px; }
.sfal-alert { color:var(--sfal-error); border:1px solid var(--sfal-error); border-radius:8px; padding:8px 10px; background:var(--sfal-layer); display:flex; flex-direction:column; gap:6px; align-items:flex-start; }
.sfal-ok { color:var(--sfal-success); border:1px solid var(--sfal-success); border-radius:8px; padding:8px 10px; background:var(--sfal-layer); }
.sfal-chip, .sfal-badge { display:inline-flex; align-items:center; min-height:28px; padding:1px 8px; border:1px solid var(--sfal-line); border-radius:8px; background:var(--sfal-soft); color:var(--sfal-ink); }
.sfal-badge[data-tone="ok"] { color:var(--sfal-success); border-color:var(--sfal-success); }
.sfal-badge[data-tone="warn"] { color:var(--sfal-warn); border-color:var(--sfal-warn); }
.sfal-panel button { display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:6px 12px; border:1px solid var(--sfal-field); border-radius:8px; background:var(--sfal-layer); color:var(--sfal-ink); font-weight:500; cursor:pointer; text-align:left; max-width:100%; }
.sfal-panel button:hover:enabled { background:var(--sfal-soft); }
.sfal-panel button:disabled { opacity:.55; cursor:not-allowed; }
.sfal-panel button.sfal-primary { border-color:transparent; background:var(--sf-btn-primary-bg, light-dark(#075c63, #14767c)); color:var(--sf-btn-primary-fg, #ffffff); font-weight:600; justify-content:center; }
.sfal-panel button.sfal-primary:hover:enabled { background:var(--sf-btn-primary-hover-bg, light-dark(#04474c, #0f6267)); color:#ffffff; }
.sfal-panel button.sfal-danger { border-color:var(--sfal-error); color:var(--sfal-error); }
.sfal-panel button[aria-pressed="true"] { border-color:var(--sfal-brand); background:var(--sfal-soft); font-weight:600; }
.sfal-panel select, .sfal-panel input[type="text"], .sfal-panel input:not([type]) { width:100%; min-width:0; min-height:36px; padding:6px 10px; border:1px solid var(--sfal-field); border-radius:8px; background:var(--sfal-layer); color:var(--sfal-ink); }
.sfal-panel input[type="radio"], .sfal-panel input[type="checkbox"] { width:auto; min-width:0; margin:2px 0 0; padding:0; accent-color:var(--sfal-brand); flex:none; }
.sfal-panel :is(button, select, input, summary):focus-visible { outline:2px solid var(--sfal-brand); outline-offset:2px; }
.sfal-label { display:flex; flex-direction:column; gap:4px; min-width:0; color:var(--sfal-muted); }
.sfal-grid { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(160px, 100%), 1fr)); gap:8px; }
.sfal-fieldset { border:0; padding:0; margin:0; display:flex; flex-direction:column; gap:6px; min-width:0; }
.sfal-fieldset legend { padding:0; margin-bottom:4px; color:var(--sfal-muted); font-weight:600; }
.sfal-modes, .sfal-checks { display:flex; flex-direction:column; gap:6px; }
.sfal-modes label, .sfal-checks label { display:flex; align-items:flex-start; gap:8px; min-width:0; cursor:pointer; color:var(--sfal-ink); }
.sfal-modes label:has(input:disabled) { opacity:.65; cursor:not-allowed; }
.sfal-inline-hint { display:block; color:var(--sfal-muted); }
.sfal-tier-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:4px; }
.sfal-tier-list li { display:flex; gap:8px; justify-content:space-between; align-items:baseline; flex-wrap:wrap; padding:3px 0; border-bottom:1px dashed var(--sfal-line); }
.sfal-tier-name { font-weight:600; }
.sfal-tier-ev[data-evidence="available"] { color:var(--sfal-success); }
.sfal-tier-ev:not([data-evidence="available"]) { color:var(--sfal-warn); }
.sfal-targets { display:flex; flex-direction:column; gap:6px; }
.sfal-panel button.sfal-target { width:100%; flex-direction:column; align-items:flex-start; gap:2px; white-space:normal; }
.sfal-panel button.sfal-target strong { font-weight:600; }
.sfal-mono { font-family:var(--sf-font-mono, ui-monospace, Menlo, Consolas, monospace); word-break:break-all; }
.sfal-code { margin:0; padding:8px 10px; border:1px solid var(--sfal-line); border-radius:8px; background:var(--sfal-soft); color:var(--sfal-ink); font-family:var(--sf-font-mono, ui-monospace, Menlo, Consolas, monospace); font-size:15px; line-height:1.5; white-space:pre-wrap; overflow-wrap:anywhere; word-break:break-all; max-width:100%; }
.sfal-wb-pair { font-size:15px; }
.sfal-wb-pair ol { margin:0; padding-left:1.25em; display:flex; flex-direction:column; gap:4px; }
.sfal-wb-pair dl { margin:0; }
.sfal-wb-pair li, .sfal-wb-pair p, .sfal-wb-pair button, .sfal-wb-pair summary { font-size:15px; }
.sfal-wb-step { display:flex; flex-direction:column; gap:8px; min-width:0; padding-top:8px; border-top:1px solid var(--sfal-line); font-size:15px; }
.sfal-wb-step:first-of-type { border-top:0; padding-top:0; }
.sfal-wb-step-title { font-weight:600; color:var(--sfal-ink); font-size:15px; }
.sfal-wb-status { display:flex; flex-direction:column; gap:4px; border:1px solid var(--sfal-line); border-radius:8px; padding:8px 10px; background:var(--sfal-soft); font-size:15px; }
.sfal-wb-status strong { font-size:15px; font-weight:600; }
.sfal-wb-status[data-wb-state="ready"] { border-color:var(--sfal-success); }
.sfal-wb-status[data-wb-state="ready"] strong { color:var(--sfal-success); }
.sfal-wb-status[data-wb-state="paired-idle"] { border-color:var(--sfal-warn); }
.sfal-wb-status[data-wb-state="paired-idle"] strong { color:var(--sfal-warn); }
.sfal-wb-manual { display:flex; flex-direction:column; gap:8px; border:1px solid var(--sfal-line); border-radius:8px; padding:8px 10px; background:var(--sfal-layer); font-size:15px; }
.sfal-wb-manual summary { font-size:15px; font-weight:600; cursor:pointer; color:var(--sfal-ink); }
.sfal-wb-manual[open] { gap:10px; }
.sfal-wb-manual-body { display:flex; flex-direction:column; gap:8px; }
.sfal-wb-copy-note { font-size:15px; color:var(--sfal-success); }
.sfal-bridge-card, .sfal-bridge-card summary, .sfal-bridge-card button, .sfal-bridge-card li, .sfal-bridge-card p, .sfal-bridge-card textarea { font-size:15px; }
.sfal-bridge-card summary { font-size:15px; font-weight:600; cursor:pointer; color:var(--sfal-ink); }
.sfal-bridge-card textarea { width:100%; min-width:0; padding:6px 10px; border:1px solid var(--sfal-field); border-radius:8px; background:var(--sfal-layer); color:var(--sfal-ink); font-family:inherit; line-height:1.55; resize:vertical; }
.sfal-bridge-step { display:flex; flex-direction:column; gap:8px; min-width:0; padding-top:8px; border-top:1px solid var(--sfal-line); font-size:15px; }
.sfal-bridge-step:first-of-type { border-top:0; padding-top:0; }
.sfal-bridge-step-title { font-weight:600; color:var(--sfal-ink); font-size:15px; }
.sfal-bridge-status { display:flex; flex-direction:column; gap:4px; border:1px solid var(--sfal-line); border-radius:8px; padding:8px 10px; background:var(--sfal-soft); font-size:15px; }
.sfal-bridge-status strong { font-size:15px; font-weight:600; }
.sfal-bridge-status[data-sb-state="online"] { border-color:var(--sfal-success); }
.sfal-bridge-status[data-sb-state="online"] strong { color:var(--sfal-success); }
.sfal-bridge-status[data-sb-state="paired-idle"] { border-color:var(--sfal-warn); }
.sfal-bridge-status[data-sb-state="paired-idle"] strong { color:var(--sfal-warn); }
.sfal-bridge-manual { display:flex; flex-direction:column; gap:8px; border:1px solid var(--sfal-line); border-radius:8px; padding:8px 10px; background:var(--sfal-layer); font-size:15px; }
.sfal-bridge-manual summary { font-size:15px; font-weight:600; cursor:pointer; color:var(--sfal-ink); }
.sfal-bridge-manual[open] { gap:10px; }
.sfal-bridge-manual-body { display:flex; flex-direction:column; gap:8px; }
.sfal-bridge-result { display:flex; flex-direction:column; gap:6px; font-size:15px; }
.sfal-bridge-copy-note { font-size:15px; color:var(--sfal-success); }
.sfal-path { color:var(--sfal-muted); }
.sfal-facts { margin:0; display:flex; flex-direction:column; gap:4px; }
.sfal-facts > div { display:grid; grid-template-columns:6.5em minmax(0, 1fr); gap:8px; }
.sfal-facts dt { color:var(--sfal-muted); }
.sfal-facts dd { margin:0; min-width:0; }
.sfal-actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.sfal-confirm { display:flex; flex-wrap:wrap; gap:6px; align-items:center; border:1px solid var(--sfal-warn); border-radius:8px; padding:6px 8px; background:var(--sfal-soft); flex-basis:100%; }
.sfal-observe { border-top:1px solid var(--sfal-line); padding-top:8px; display:flex; flex-direction:column; gap:6px; }
.sfal-observe ol { margin:0; padding:0; list-style:none; display:flex; flex-direction:column; gap:8px; max-height:320px; overflow:auto; }
.sfal-observe li { border:1px solid var(--sfal-line); border-radius:8px; padding:8px; background:var(--sfal-layer); }
.sfal-role { display:inline-block; font-weight:600; color:var(--sfal-muted); margin-bottom:2px; }
.sfal-observe p { white-space:pre-wrap; margin:0; }
.sfal-self { display:flex; flex-direction:column; gap:8px; }
@media (prefers-reduced-motion:no-preference) { .sfal-panel button, .sfal-panel select, .sfal-panel input { transition:background-color 110ms ease, border-color 110ms ease; } }
@media (prefers-reduced-motion:reduce) { .sfal-panel * { transition:none !important; animation:none !important; } }
@container sfr (max-width:345px) { .sfal-facts > div { grid-template-columns:5.5em minmax(0, 1fr); } }
`;

export interface AgentLinkPanelProps {
  /** The already-bound SuperFish session UID (never a host session id). */
  readonly sessionUid: string;
  /**
   * Optional quick-create hand-off: pre-select the external target application (ChatGPT's
   * sub-capabilities stay split as `chatgpt` vs `codex`). It only seeds the form with mode
   * "command"; no probe, bind or send is performed until the user explicitly acts.
   */
  readonly initialApp?: LinkApp;
  /**
   * Optional initial mode for the hand-off. Defaults to "command" when `initialApp` is given and
   * to the historical "self" otherwise. Unverified modes are never auto-downgraded.
   */
  readonly initialMode?: LinkMode;
}

type ActionKind = "bind" | "unbind" | "clear" | "targets" | "observe" | "probe" | "wb-pair";
type ConfirmKind = "unbind" | "clear" | null;

function deviceOnlineState(device: LinkDevice): LinkDeviceOnlineState {
  if (device.onlineState === "online" || device.onlineState === "unverified" || device.onlineState === "offline") {
    return device.onlineState;
  }
  return device.online ? "online" : "offline";
}

export type WorkbuddyConnectorState = "unpaired" | "paired-idle" | "ready";

export interface WorkbuddyProbeSummary {
  readonly ok: boolean;
  readonly message?: string;
}

/**
 * Pure three-state lamp for the WorkBuddy connector card. A failed explicit probe always wins over
 * any stale catalog entry: a previously "available" connector never reports ready right after the
 * user saw a paired-but-not-claiming (or unpaired) answer.
 */
export function classifyWorkbuddyConnectorState(
  entry: LinkEntry | null,
  lastProbe: WorkbuddyProbeSummary | null,
): WorkbuddyConnectorState {
  const probeFailed = lastProbe !== null && lastProbe.ok === false;
  if (!probeFailed && entry?.capabilities?.tiers?.connector === "available") return "ready";
  if (probeFailed) {
    const message = typeof lastProbe.message === "string" ? lastProbe.message : "";
    if (message.includes("已配对") || message.includes("握手后未能保持可用状态")) return "paired-idle";
  }
  return "unpaired";
}

function createBridgeRequestId(): string {
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") return cryptoObj.randomUUID();
  } catch {
    /* fall back below */
  }
  return `bridge-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function bridgeResultText(result: LinkSessionBridgeSendResult): string {
  const reason = typeof result.reason === "string" ? result.reason : "";
  if (reason === "not-online") return "会话已不在线接单，请先点「检查连接状态」确认绿灯";
  if (reason === "lane-busy") return "上一个任务还在执行中，请等它返回";
  if (reason === "reply-timeout" || result.status === "timeout") {
    return "等待回复超时，结果未确认。请勿重复发送相同任务，可先在目标会话里核实。";
  }
  if (result.status === "uncertain" || reason === "outcome-unknown") {
    return "发送结果未知，请勿自动重试或改投，请先人工核实。";
  }
  return reason.length > 0
    ? `任务未完成，请核对目标会话后再决定是否重试（${reason}）。`
    : "任务未完成，请核对目标会话后再决定是否重试。";
}

export function AgentLinkPanel({ sessionUid, initialApp, initialMode }: AgentLinkPanelProps): ReactNode {
  const uid = typeof sessionUid === "string" ? sessionUid : "";
  const hasUid = uid.trim().length > 0;
  const nameBase = useId();

  const aliveRef = useRef(true);
  const sessionSeqRef = useRef(0);
  const catalogReqRef = useRef(0);
  const bindingReqRef = useRef(0);
  const targetsReqRef = useRef(0);
  const observeReqRef = useRef(0);
  const pairingReqRef = useRef(0);
  const wbStatusReqRef = useRef(0);
  const wbCheckingRef = useRef(false);
  const bridgeSeqRef = useRef(0);
  const bridgeBusyRef = useRef(false);
  const bridgeCheckingRef = useRef(false);
  const bridgeSendingRef = useRef(false);
  const bridgeResettingRef = useRef(false);
  const bridgeCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * The last send attempt whose outcome is not yet known (transport failure, or a host result of
   * `uncertain` / `timeout`). Retrying the exact same text reuses this requestId so the host's
   * idempotency cache prevents a duplicate task; any change of session / app / mode / device
   * clears it together with every other bridge state.
   */
  const bridgeUnknownAttemptRef = useRef<{ requestId: string; text: string } | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const actionRef = useRef<ActionKind | null>(null);
  const actionRunRef = useRef(0);
  const autoTierRef = useRef("");
  const modelRef = useRef("");
  const unbindTriggerRef = useRef<HTMLButtonElement | null>(null);
  const clearTriggerRef = useRef<HTMLButtonElement | null>(null);
  const confirmUnbindRef = useRef<HTMLButtonElement | null>(null);
  const confirmClearRef = useRef<HTMLButtonElement | null>(null);
  const cancelFocusRef = useRef<ConfirmKind>(null);

  const [catalog, setCatalog] = useState<LinkCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [binding, setBinding] = useState<LinkBinding | null>(null);
  const [bindingLoading, setBindingLoading] = useState(false);
  const [bindingLoaded, setBindingLoaded] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);

  const [deviceId, setDeviceId] = useState<string>(LINK_LOCAL_DEVICE);
  const [app, setApp] = useState<string>("dsh");
  const [subApp, setSubApp] = useState<"dsh" | "chatgpt" | "codex" | "antigravity" | "workbuddy" | "zcode">("dsh");
  const [mode, setMode] = useState<LinkMode>("self");

  const [query, setQuery] = useState("");
  const [targets, setTargets] = useState<readonly LinkTarget[] | null>(null);
  const [targetsComplete, setTargetsComplete] = useState(true);
  const [targetsLoading, setTargetsLoading] = useState(false);
  const [targetsError, setTargetsError] = useState<string | null>(null);
  const [selectedNativeId, setSelectedNativeId] = useState<string | null>(null);
  const [newTarget, setNewTarget] = useState(false);
  const [title, setTitle] = useState("");
  const [tier, setTier] = useState<LinkTier | "">("");
  const [tierNote, setTierNote] = useState<string | null>(null);
  const [model, setModel] = useState("");
  /** Previously selected target model cleared by a catalog refresh; blocks bind until resolved. */
  const [modelStale, setModelStale] = useState<string | null>(null);
  const [keepContext, setKeepContext] = useState(true);
  const [accountConfirmed, setAccountConfirmed] = useState(false);

  const [observeTurns, setObserveTurns] = useState<readonly LinkTurn[] | null>(null);
  const [observeLoading, setObserveLoading] = useState(false);
  const [observeError, setObserveError] = useState<string | null>(null);
  const [workbuddyPairing, setWorkbuddyPairing] = useState<LinkWorkbuddyPairing | null>(null);
  const [workbuddyPairingError, setWorkbuddyPairingError] = useState<string | null>(null);
  const [wbLastProbe, setWbLastProbe] = useState<WorkbuddyProbeSummary | null>(null);
  const [wbChecking, setWbChecking] = useState(false);
  const [wbOnlineNotice, setWbOnlineNotice] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [sessionBridgeGuide, setSessionBridgeGuide] = useState<LinkSessionBridgeGuide | null>(null);
  const [sessionBridgeError, setSessionBridgeError] = useState<string | null>(null);
  const [sessionBridgeNotice, setSessionBridgeNotice] = useState<string | null>(null);
  const [sessionBridgeDetail, setSessionBridgeDetail] = useState<string | null>(null);
  const [sbState, setSbState] = useState<LinkSessionBridgeState>("unpaired");
  const [sbBusy, setSbBusy] = useState(false);
  const [sbChecking, setSbChecking] = useState(false);
  const [sbSending, setSbSending] = useState(false);
  const [sbResetting, setSbResetting] = useState(false);
  const [sbTaskText, setSbTaskText] = useState("");
  const [sbResult, setSbResult] = useState<LinkSessionBridgeSendResult | null>(null);
  const [bridgeCopiedKind, setBridgeCopiedKind] = useState<string | null>(null);
  const [bridgeCopyError, setBridgeCopyError] = useState<string | null>(null);

  const [action, setAction] = useState<ActionKind | null>(null);
  const [confirm, setConfirm] = useState<ConfirmKind>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Mirror the selected model synchronously so a pending invalidation effect can never override
  // an explicit user choice made after the render that scheduled it.
  modelRef.current = model;

  const begin = useCallback((kind: ActionKind): number | null => {
    if (actionRef.current !== null) return null;
    const token = ++actionRunRef.current;
    actionRef.current = kind;
    setAction(kind);
    return token;
  }, []);

  const end = useCallback((token: number): void => {
    if (actionRunRef.current !== token) return;
    actionRef.current = null;
    setAction(null);
  }, []);

  const loadCatalog = useCallback(async (targetUid: string, forDevice: string): Promise<void> => {
    const seq = sessionSeqRef.current;
    const req = ++catalogReqRef.current;
    setCatalog(null);
    setCatalogLoading(true);
    setCatalogError(null);
    setProbeError(null);
    const res = await getLinkCatalog({ deviceId: forDevice, sessionUid: targetUid });
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== catalogReqRef.current) return;
    setCatalogLoading(false);
    if (!res.ok) {
      setCatalogError(res.message);
      return;
    }
    setCatalog(res.data);
  }, []);

  const loadBinding = useCallback(async (targetUid: string, clearObserve = true): Promise<void> => {
    const seq = sessionSeqRef.current;
    const req = ++bindingReqRef.current;
    setBindingLoading(true);
    setBindingError(null);
    setBindingLoaded(false);
    if (clearObserve) {
      observeReqRef.current++;
      setObserveTurns(null);
      setObserveError(null);
    }
    const res = await getLinkBinding(targetUid);
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== bindingReqRef.current) return;
    setBindingLoading(false);
    setBindingLoaded(true);
    if (!res.ok) {
      setBindingError(res.message);
      return;
    }
    setBinding(res.data.binding);
    setKeepContext(res.data.binding ? res.data.binding.keepContext : true);
    setAccountConfirmed(false);
    setConfirm(null);
    setActionError(null);
  }, []);

  // Mount lifetime: late responses after unmount are always discarded.
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      sessionSeqRef.current++;
      pairingReqRef.current++;
      wbStatusReqRef.current++;
      bridgeSeqRef.current++;
      actionRunRef.current++;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (bridgeCopyTimerRef.current !== null) {
        clearTimeout(bridgeCopyTimerRef.current);
        bridgeCopyTimerRef.current = null;
      }
    };
  }, []);

  // Session change: clear every piece of selection/observation data before loading the new session.
  useEffect(() => {
    sessionSeqRef.current++;
    catalogReqRef.current++;
    bindingReqRef.current++;
    targetsReqRef.current++;
    observeReqRef.current++;
    pairingReqRef.current++;
    wbStatusReqRef.current++;
    wbCheckingRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    actionRunRef.current++;
    actionRef.current = null;
    autoTierRef.current = "";
    setAction(null);
    setCatalog(null);
    setCatalogLoading(false);
    setCatalogError(null);
    setProbeError(null);
    setBinding(null);
    setBindingLoading(false);
    setBindingLoaded(false);
    setBindingError(null);
    setDeviceId(LINK_LOCAL_DEVICE);
    // Hand-off initialization only seeds the form (external target → app + default "command");
    // without a hand-off target the historical local/self defaults stay untouched.
    const initial = linkInitialSelection(initialApp, initialMode);
    setApp(initial.app);
    setSubApp(initial.subApp);
    setMode(initial.mode);
    setQuery("");
    setTargets(null);
    setTargetsComplete(true);
    setTargetsLoading(false);
    setTargetsError(null);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setTier("");
    setTierNote(null);
    modelRef.current = "";
    setModel("");
    setModelStale(null);
    setKeepContext(true);
    setAccountConfirmed(false);
    setObserveTurns(null);
    setObserveLoading(false);
    setObserveError(null);
    setWorkbuddyPairing(null);
    setWorkbuddyPairingError(null);
    setWbLastProbe(null);
    setWbChecking(false);
    setWbOnlineNotice(null);
    setCopiedKind(null);
    setCopyError(null);
    setConfirm(null);
    setActionError(null);
    setFormError(null);
    setNotice(null);
    if (!hasUid) return;
    void loadCatalog(uid, LINK_LOCAL_DEVICE);
    void loadBinding(uid);
  }, [uid, hasUid, initialApp, initialMode, loadCatalog, loadBinding]);

  const entry: LinkEntry | null = useMemo(
    () => (catalog ? linkEntryForApp(catalog.entries, subApp) : null),
    [catalog, subApp],
  );
  const scope = entry?.scope ?? null;
  const accountAssurance = linkAccountAssurance(subApp);
  const accountWarningRequired = linkAccountNeedsConfirmation(subApp);
  const bindingAccountAssurance = binding ? linkAccountAssurance(binding.app) : null;
  const officialAccountText = accountAssurance.level === "verified" && !scope
    ? "待核（程序/配置域尚未核验）"
    : `${accountAssurance.label}${accountAssurance.detail ? `（${accountAssurance.detail}）` : ""}`;
  const entryIdentity = entry
    ? [
        entry.app,
        entry.scope?.deviceId ?? "",
        entry.scope?.profileId ?? "",
        entry.scope?.workspace ?? "",
        JSON.stringify(entry.capabilities ?? null),
        entry.recommended ?? "",
      ].join("|")
    : "";

  // Only an explicitly recommended, verified-available tier is pre-filled. Unknown recommendations
  // stay unselected so picking a lower tier is always an explicit user choice.
  useEffect(() => {
    if (mode === "self" || !entry) return;
    if (autoTierRef.current === entryIdentity) return;
    autoTierRef.current = entryIdentity;
    const recommendation = linkRecommended(entry);
    setTier(recommendation.tier ?? "");
    setTierNote(recommendation.note);
  }, [mode, entry, entryIdentity]);

  // A catalog refresh can invalidate the selected tier; never keep a stale available-looking value.
  useEffect(() => {
    if (tier && linkTierEvidence(entry, tier) !== "available") setTier("");
  }, [entry, tier]);

  // A catalog refresh can also remove the selected target model. Clear it and require an explicit
  // new choice (another model, or explicitly "由目标应用决定") before binding; never silently
  // substitute the target application's default model.
  useEffect(() => {
    if (!catalog) return;
    const current = modelRef.current;
    if (current === "") return;
    const availableModels = linkEntryForApp(catalog.entries, subApp)?.capabilities?.models;
    if (Array.isArray(availableModels) && availableModels.includes(current)) return;
    modelRef.current = "";
    setModel("");
    setModelStale(current);
  }, [catalog, subApp]);

  useEffect(() => {
    if (confirm === "unbind") confirmUnbindRef.current?.focus();
    else if (confirm === "clear") confirmClearRef.current?.focus();
    else {
      // Returning focus to the trigger after an inline confirmation is cancelled.
      if (cancelFocusRef.current === "unbind") unbindTriggerRef.current?.focus();
      else if (cancelFocusRef.current === "clear") clearTriggerRef.current?.focus();
      cancelFocusRef.current = null;
    }
  }, [confirm]);

  const devices: readonly LinkDevice[] = catalog && Array.isArray(catalog.devices) && catalog.devices.length
    ? catalog.devices
    : [{ deviceId: LINK_LOCAL_DEVICE, label: "本机", online: true }];
  const commandReady = catalog?.commandReady === true;
  const directReady = catalog?.directReady === true;
  const bindingKnown = bindingLoaded && !bindingError && !bindingLoading;
  const external = mode !== "self";
  const selectedTarget = selectedNativeId && targets
    ? targets.find((target) => target.nativeId === selectedNativeId) ?? null
    : null;
  const targetModels: readonly string[] = entry && Array.isArray(entry.capabilities?.models)
    ? entry.capabilities.models
    : [];
  // `modelStale` alone must always block: the invalidation effect clears `model` to "", so keying
  // the block on `model !== ""` would release the guard after the cleanup it is meant to enforce.
  const targetModelInvalid = modelStale !== null || (model !== "" && !targetModels.includes(model));
  const staleModelName = modelStale ?? (targetModelInvalid ? model : null);
  const tierGuide = entry ? linkTierGuidance(entry) : null;
  const wbState = classifyWorkbuddyConnectorState(entry, wbLastProbe);
  const wbProbeFailureDetail = wbLastProbe !== null && wbLastProbe.ok === false
    && typeof wbLastProbe.message === "string"
    && wbLastProbe.message.length > 0
    && !/(?:尚未配对|已配对|配对请求无效|握手后未能保持可用状态)/.test(wbLastProbe.message)
    ? wbLastProbe.message
    : null;

  let blockedReason: string | null = null;
  if (external) {
    if (!bindingKnown) blockedReason = "尚未读取到当前绑定，暂不能保存";
    else if (!entry) blockedReason = "尚未读取到该能力的探测结果";
    else if (!scope) blockedReason = "尚未完成程序/配置域核验，无法绑定";
    else if (mode === "command" && !commandReady) blockedReason = "默认指挥当前未确认可用";
    else if (mode === "direct" && !directReady) blockedReason = "程序直传当前未确认可用";
    else if (!tier) blockedReason = "请选择已验证可用的档位";
    else if (linkTierEvidence(entry, tier) !== "available") blockedReason = "所选档位尚未验证可用";
    else if (targetModelInvalid) blockedReason = "目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」";
    else if (newTarget && !entry.capabilities?.create) blockedReason = "该应用当前不支持新建目标";
    else if (!newTarget && !selectedTarget) blockedReason = "请选择原会话，或明确选择新建目标";
    else if (!title.trim()) blockedReason = "请填写会话标题";
    else if (accountWarningRequired && !accountConfirmed) blockedReason = "请先勾选确认已在目标应用核对当前账号与目标会话归属";
  }
  const canBind = external && blockedReason === null && action === null;
  const canReturnSelf = mode === "self" && binding !== null && bindingKnown && action === null;

  const clearWorkbuddyPairing = (): void => {
    pairingReqRef.current++;
    wbStatusReqRef.current++;
    wbCheckingRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setWorkbuddyPairing(null);
    setWorkbuddyPairingError(null);
    setWbLastProbe(null);
    setWbChecking(false);
    setWbOnlineNotice(null);
    setCopiedKind(null);
    setCopyError(null);
  };

  const bridgeReset = useCallback((): void => {
    bridgeSeqRef.current++;
    bridgeBusyRef.current = false;
    bridgeCheckingRef.current = false;
    bridgeSendingRef.current = false;
    bridgeResettingRef.current = false;
    bridgeUnknownAttemptRef.current = null;
    if (bridgeCopyTimerRef.current !== null) {
      clearTimeout(bridgeCopyTimerRef.current);
      bridgeCopyTimerRef.current = null;
    }
    setSessionBridgeGuide(null);
    setSessionBridgeError(null);
    setSessionBridgeNotice(null);
    setSessionBridgeDetail(null);
    setSbState("unpaired");
    setSbBusy(false);
    setSbChecking(false);
    setSbSending(false);
    setSbResetting(false);
    setSbTaskText("");
    setSbResult(null);
    setBridgeCopiedKind(null);
    setBridgeCopyError(null);
  }, []);

  // Any change of source session / target app / mode / device invalidates all bridge state and
  // any pending bridge response. Merely expanding the <details> never runs this effect.
  useEffect(() => {
    bridgeReset();
    return () => {
      bridgeSeqRef.current++;
    };
  }, [uid, subApp, mode, deviceId, bridgeReset]);

  const resetTargetState = (): void => {
    targetsReqRef.current++;
    clearWorkbuddyPairing();
    autoTierRef.current = "";
    setQuery("");
    setTargets(null);
    setTargetsComplete(true);
    setTargetsLoading(false);
    setTargetsError(null);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setTier("");
    setTierNote(null);
    modelRef.current = "";
    setModel("");
    setModelStale(null);
    setFormError(null);
    setNotice(null);
    setConfirm(null);
    setProbeError(null);
    setAccountConfirmed(false);
  };

  const changeDevice = (next: string): void => {
    if ((action !== null && action !== "wb-pair") || !hasUid || next === deviceId) return;
    setDeviceId(next);
    if (mode === "self") setMode("command");
    resetTargetState();
    observeReqRef.current++;
    setObserveTurns(null);
    setObserveError(null);
    void loadCatalog(uid, next);
  };

  const changeApp = (next: string): void => {
    if (action !== null && action !== "wb-pair") return;
    const top = LINK_APP_DEFINITIONS.find((definition) => definition.app === next)?.app;
    if (!top) return;
    setApp(top);
    setSubApp(top === "chatgpt" ? "chatgpt" : top);
    if (mode === "self") setMode("command");
    resetTargetState();
  };

  const changeSub = (next: "chatgpt" | "codex"): void => {
    if ((action !== null && action !== "wb-pair") || next === subApp) return;
    setSubApp(next);
    resetTargetState();
  };

  const changeMode = (next: LinkMode): void => {
    if (action !== null || next === mode) return;
    if (next === "command" && !commandReady) return;
    if (next === "direct" && !directReady) return;
    clearWorkbuddyPairing();
    setMode(next);
    setTargets(null);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setQuery("");
    setTargetsError(null);
    setTargetsComplete(true);
    targetsReqRef.current++;
    setFormError(null);
    setNotice(null);
    setConfirm(null);
    setAccountConfirmed(false);
    if (next !== "self") {
      autoTierRef.current = "";
      setTier("");
      setTierNote(null);
    }
  };

  const pickTarget = (target: LinkTarget): void => {
    if (action !== null) return;
    setSelectedNativeId(target.nativeId);
    setNewTarget(false);
    setTitle(target.title || "");
    setFormError(null);
    setNotice(null);
    setAccountConfirmed(false);
  };

  const pickNewTarget = (): void => {
    if (action !== null || !entry?.capabilities?.create) return;
    setSelectedNativeId(null);
    setNewTarget(true);
    setTitle(query.trim());
    setFormError(null);
    setNotice(null);
    setAccountConfirmed(false);
  };

  const applyBinding = (next: LinkBinding | null): void => {
    setBinding(next);
    setKeepContext(next ? next.keepContext : true);
    setBindingLoaded(true);
    setBindingError(null);
    setObserveTurns(null);
    setObserveError(null);
    observeReqRef.current++;
    bindingReqRef.current++;
    setConfirm(null);
    setActionError(null);
    setAccountConfirmed(false);
    modelRef.current = "";
    setModel("");
    setModelStale(null);
  };

  const lookupTargets = async (): Promise<void> => {
    if (!hasUid || !scope || !entry || action !== null) return;
    const token = begin("targets");
    if (token === null) return;
    const seq = sessionSeqRef.current;
    const req = ++targetsReqRef.current;
    const snapshot = { sessionUid: uid, deviceId, app: subApp, query };
    setTargetsLoading(true);
    setTargetsError(null);
    setTargets(null);
    setTargetsComplete(true);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setAccountConfirmed(false);
    setFormError(null);
    setNotice(null);
    const res = await findLinkTargets(snapshot);
    setTargetsLoading(false);
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== targetsReqRef.current) return;
    if (!res.ok) {
      setTargetsError(res.message);
      return;
    }
    setTargets(Array.isArray(res.data.targets) ? res.data.targets : []);
    setTargetsComplete(res.data.complete === true);
  };

  /** Explicit POST /probe for the selected device; carries sessionUid so the trusted driver can derive the source workspace. */
  const probeDevice = async (): Promise<void> => {
    if (!hasUid || action !== null) return;
    const token = begin("probe");
    if (token === null) return;
    const seq = sessionSeqRef.current;
    setProbeError(null);
    setCatalogError(null);
    setFormError(null);
    setNotice(null);
    const res = await probeLinkDevice({ deviceId, sessionUid: uid });
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current) return;
    if (!res.ok) {
      setProbeError(res.message);
      return;
    }
    // The explicit probe is the newest server evidence; discard any catalog GET that was
    // started before it and has not answered yet, so it cannot overwrite this result or
    // leave the loading flag set over the success notice.
    catalogReqRef.current++;
    setCatalogLoading(false);
    setCatalogError(null);
    targetsReqRef.current++;
    autoTierRef.current = "";
    setTargets(null);
    setTargetsComplete(true);
    setTargetsError(null);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setAccountConfirmed(false);
    setTier("");
    setTierNote(null);
    setCatalog(res.data);
    setNotice("当前设备探测已完成，结果已更新；不会自动保存绑定或发送消息。");
  };

  /** Clipboard write is only ever reached from an explicit button onClick; never auto-called. */
  const copyText = async (text: string): Promise<boolean> => {
    try {
      if (typeof navigator === "undefined") return false;
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== "function") return false;
      await clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  };

  const handleWorkbuddyCopy = async (
    kind: "setup" | "pair" | "code" | "mcp" | "reconnect",
    text: string,
  ): Promise<void> => {
    const ok = await copyText(text);
    if (!aliveRef.current) return;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (ok) {
      setCopiedKind(kind);
      setCopyError(null);
    } else {
      setCopiedKind(null);
      setCopyError("复制失败，请手动选中复制");
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (!aliveRef.current) return;
      setCopiedKind(null);
      setCopyError(null);
    }, 4000);
  };

  /**
   * Explicit click only: POST /probe advances real host state (it consumes a pairing invite and
   * writes the host acceptance), so it is never run on a timer or automatically. It does not take
   * the global `action` lock and never resets the user's tier/title/target/model/account fields.
   */
  const checkWorkbuddyStatus = async (): Promise<void> => {
    if (!hasUid || wbCheckingRef.current) return;
    wbCheckingRef.current = true;
    const seq = sessionSeqRef.current;
    const req = ++wbStatusReqRef.current;
    setWbChecking(true);
    const res = await probeLinkDevice({ deviceId, sessionUid: uid, app: "workbuddy" });
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== wbStatusReqRef.current) return;
    wbCheckingRef.current = false;
    setWbChecking(false);
    if (!res.ok) {
      setWbLastProbe({ ok: false, message: res.message });
      return;
    }
    setWbLastProbe({ ok: true });
    const data = res.data;
    const probedEntries: LinkEntry[] = Array.isArray(data?.entries)
      ? data.entries.filter((item): item is LinkEntry => Boolean(item) && item.app === "workbuddy")
      : [];
    setCatalog((prev) => {
      if (!prev) return data;
      if (probedEntries.length === 0) return prev;
      const merged: LinkEntry[] = [];
      let inserted = false;
      for (const item of prev.entries) {
        if (item && item.app === "workbuddy") {
          if (!inserted) {
            merged.push(...probedEntries);
            inserted = true;
          }
        } else {
          merged.push(item);
        }
      }
      if (!inserted) merged.push(...probedEntries);
      return { ...prev, entries: merged };
    });
  };

  /** Explicit owner click only: obtain the one-time code, MCP config and the two-step guide texts. */
  const requestWorkbuddyConfig = async (): Promise<void> => {
    if (!hasUid || action !== null) return;
    if (subApp !== "workbuddy" || !external) return;
    const token = begin("wb-pair");
    if (token === null) return;
    const seq = sessionSeqRef.current;
    const req = ++pairingReqRef.current;
    // Every round clears any previously displayed code/config and copy feedback before the request.
    setWorkbuddyPairing(null);
    setWorkbuddyPairingError(null);
    setWbOnlineNotice(null);
    setWbLastProbe(null);
    setCopiedKind(null);
    setCopyError(null);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const res = await requestWorkbuddyPairing(uid);
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== pairingReqRef.current) return;
    if (!res.ok) {
      if (typeof res.message === "string" && res.message.includes("正在领取等待")) {
        // The dedicated session is already online and claiming: a healthy state, not an error.
        // This one status check is triggered by the explicit click above; it is never scheduled.
        setWbOnlineNotice("WorkBuddy 专用会话当前已在线接单。");
        void checkWorkbuddyStatus();
        return;
      }
      setWorkbuddyPairingError(res.message);
      return;
    }
    setWorkbuddyPairing(res.data);
    setWbLastProbe(null);
    setCopiedKind(null);
    setCopyError(null);
  };

  /** Explicit copy buttons only; never called by effects, status refreshes or generate results. */
  const handleBridgeCopy = async (
    kind: "setup" | "pair" | "code" | "mcp" | "resume",
    text: string,
  ): Promise<void> => {
    const ok = await copyText(text);
    if (!aliveRef.current) return;
    if (bridgeCopyTimerRef.current !== null) {
      clearTimeout(bridgeCopyTimerRef.current);
      bridgeCopyTimerRef.current = null;
    }
    if (ok) {
      setBridgeCopiedKind(kind);
      setBridgeCopyError(null);
    } else {
      setBridgeCopiedKind(null);
      setBridgeCopyError("复制失败，请手动选中复制");
    }
    bridgeCopyTimerRef.current = setTimeout(() => {
      bridgeCopyTimerRef.current = null;
      if (!aliveRef.current) return;
      setBridgeCopiedKind(null);
      setBridgeCopyError(null);
    }, 4000);
  };

  /**
   * Explicit click only: POST /session-bridge-status. It may consume the invite and write the host
   * acceptance, so it is never scheduled or called on mount / on expanding the card.
   */
  const checkSessionBridgeStatus = async (): Promise<void> => {
    if (!hasUid || bridgeCheckingRef.current) return;
    if (subApp !== "antigravity" && subApp !== "zcode") return;
    if (deviceId !== LINK_LOCAL_DEVICE) return;
    bridgeCheckingRef.current = true;
    setSbChecking(true);
    const seq = bridgeSeqRef.current;
    const res = await probeSessionBridge({ sessionUid: uid, app: subApp, deviceId });
    if (!aliveRef.current || seq !== bridgeSeqRef.current) return;
    bridgeCheckingRef.current = false;
    setSbChecking(false);
    if (!res.ok) {
      setSessionBridgeError(res.message);
      return;
    }
    setSessionBridgeError(null);
    setSbState(res.data.state);
    setSessionBridgeDetail(res.data.detail);
  };

  /** Explicit click only: obtain the one-time code, MCP config and the two-step guide texts. */
  const requestSessionBridgeConfig = async (): Promise<void> => {
    if (!hasUid || bridgeBusyRef.current) return;
    if (subApp !== "antigravity" && subApp !== "zcode") return;
    if (deviceId !== LINK_LOCAL_DEVICE) return;
    if (!external) return;
    bridgeBusyRef.current = true;
    const seq = bridgeSeqRef.current;
    setSbBusy(true);
    setSessionBridgeGuide(null);
    setSessionBridgeError(null);
    setSessionBridgeNotice(null);
    setSessionBridgeDetail(null);
    setBridgeCopiedKind(null);
    setBridgeCopyError(null);
    if (bridgeCopyTimerRef.current !== null) {
      clearTimeout(bridgeCopyTimerRef.current);
      bridgeCopyTimerRef.current = null;
    }
    const res = await requestSessionBridgeGuide({ sessionUid: uid, app: subApp, deviceId });
    if (!aliveRef.current || seq !== bridgeSeqRef.current) return;
    bridgeBusyRef.current = false;
    setSbBusy(false);
    if (!res.ok) {
      if (typeof res.message === "string" && res.message.includes("正在领取等待")) {
        // The target session is already online and claiming: a healthy state, not an error.
        // This status check is triggered by the explicit click above; it is never scheduled.
        setSessionBridgeNotice("当前应用专用会话正在领取等待，已在接单。");
        void checkSessionBridgeStatus();
        return;
      }
      setSessionBridgeError(res.message);
      return;
    }
    setSessionBridgeGuide(res.data);
    setSessionBridgeDetail(null);
    setBridgeCopiedKind(null);
    setBridgeCopyError(null);
  };

  /** Explicit click only: clear the SuperFish-side bridge state for this lane. */
  const resetSessionBridgeConfig = async (): Promise<void> => {
    if (!hasUid || bridgeResettingRef.current) return;
    if (subApp !== "antigravity" && subApp !== "zcode") return;
    if (deviceId !== LINK_LOCAL_DEVICE) return;
    bridgeResettingRef.current = true;
    setSbResetting(true);
    setSessionBridgeError(null);
    setSessionBridgeNotice(null);
    const seq = bridgeSeqRef.current;
    const res = await resetSessionBridge({ sessionUid: uid, app: subApp, deviceId });
    if (!aliveRef.current || seq !== bridgeSeqRef.current) return;
    bridgeResettingRef.current = false;
    setSbResetting(false);
    if (!res.ok) {
      setSessionBridgeError(res.message);
      return;
    }
    setSessionBridgeGuide(null);
    bridgeUnknownAttemptRef.current = null;
    setSbState("unpaired");
    setSessionBridgeDetail(null);
    setSbResult(null);
    setBridgeCopiedKind(null);
    setBridgeCopyError(null);
    setSessionBridgeNotice("已重置此桥接配对。");
  };

  /** Explicit click only; only allowed while the status lamp is green and the text is non-empty. */
  const sendSessionBridgeTaskNow = async (): Promise<void> => {
    if (!hasUid || sbState !== "online" || bridgeSendingRef.current) return;
    if (subApp !== "antigravity" && subApp !== "zcode") return;
    if (deviceId !== LINK_LOCAL_DEVICE) return;
    if (!external) return;
    const text = sbTaskText;
    if (text.trim().length === 0) return;
    bridgeSendingRef.current = true;
    setSbSending(true);
    setSbResult(null);
    setSessionBridgeError(null);
    setSessionBridgeNotice(null);
    const seq = bridgeSeqRef.current;
    const attempt = bridgeUnknownAttemptRef.current;
    const requestId = attempt !== null && attempt.text === text ? attempt.requestId : createBridgeRequestId();
    bridgeUnknownAttemptRef.current = { requestId, text };
    const res = await sendSessionBridgeTask({ sessionUid: uid, app: subApp, deviceId, requestId, text });
    if (!aliveRef.current || seq !== bridgeSeqRef.current) return;
    bridgeSendingRef.current = false;
    setSbSending(false);
    if (!res.ok) {
      // The request may have reached the target even though no reply envelope came back. Keep the
      // attempt ref so clicking again with the same text reuses this requestId (host idempotency
      // returns the cached result / refuses a duplicate), and say so honestly instead of inviting
      // a fresh-id resend.
      const detail = typeof res.message === "string" && res.message.length > 0 ? `（${res.message}）` : "";
      setSessionBridgeError(
        `发送结果未知：请求超时或连接中断，目标会话可能已收到任务。请先核对目标会话后再决定；再次发送相同任务会复用同一请求编号，不会重复派单。${detail}`,
      );
      return;
    }
    if (res.data.status === "completed" || res.data.status === "rejected") {
      // Definitively finished (rejected tasks are removed from the host cache): the next click is
      // a brand-new task and must get a fresh requestId.
      bridgeUnknownAttemptRef.current = null;
    }
    setSbResult(res.data);
  };

  const readObserve = async (): Promise<void> => {
    const current = binding;
    if (!current || !current.nativeId || !bindingKnown || !hasUid || action !== null) return;
    const token = begin("observe");
    if (token === null) return;
    const seq = sessionSeqRef.current;
    const req = ++observeReqRef.current;
    setObserveError(null);
    setActionError(null);
    setNotice(null);
    setObserveLoading(true);
    setObserveTurns(null);
    const res = await observeLink({ sessionUid: uid, expectedGeneration: current.generation });
    setObserveLoading(false);
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current || req !== observeReqRef.current) return;
    if (!res.ok) {
      setObserveError(res.message);
      return;
    }
    setObserveTurns(Array.isArray(res.data.turns) ? res.data.turns : []);
  };

  // Opens (or raises) the read-only spectate window via the existing window bridge event.
  // No network request, no binding mutation and no full-screen overlay is created here.
  const openSpectateWindow = (): void => {
    const current = binding;
    if (!current || !current.nativeId || !bindingKnown || !hasUid) return;
    if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
    const detail: SuperfishAgentLinkSpectateDetail = {
      sessionUid: uid,
      generation: current.generation,
      title: current.title,
    };
    try {
      window.dispatchEvent(new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, { detail }));
    } catch {
      /* dispatching is best-effort; the panel stays usable even without a window event bus */
    }
  };

  const runBindingAction = async (kind: "unbind" | "clear"): Promise<void> => {
    const current = binding;
    if (!current || !bindingKnown || !hasUid || action !== null) return;
    const token = begin(kind);
    if (token === null) return;
    const seq = sessionSeqRef.current;
    setActionError(null);
    setNotice(null);
    setFormError(null);
    const res = kind === "unbind"
      ? await unbindLink({ sessionUid: uid, expectedGeneration: current.generation })
      : await clearLink({ sessionUid: uid, expectedGeneration: current.generation });
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current) return;
    if (!res.ok) {
      setActionError(res.message);
      setConfirm(null);
      return;
    }
    const next = res.data.binding;
    applyBinding(next);
    if (kind === "unbind") {
      setNotice(next === null
        ? "已返回本体，外部绑定已解除。"
        : "解除请求已处理，当前绑定以服务端返回为准。");
    } else {
      setNotice(next === null
        ? "已清除 SuperFish 留存内容；当前绑定以服务端返回为准。原会话未被删除。"
        : "已清除 SuperFish 留存内容并关闭留存，目标配置保留。原会话未被删除。");
    }
  };

  const submitBinding = async (): Promise<void> => {
    if (!hasUid || !bindingKnown || action !== null) return;
    if (mode === "self") {
      if (!binding) return;
      await runBindingAction("unbind");
      return;
    }
    if (!entry || !scope || !tier || linkTierEvidence(entry, tier) !== "available") return;
    if (mode === "command" && !commandReady) return;
    if (mode === "direct" && !directReady) return;
    if (!title.trim()) return;
    if (targetModelInvalid) {
      setFormError("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
      return;
    }
    if (newTarget && !entry.capabilities?.create) return;
    if (!newTarget && !selectedTarget) return;
    if (accountWarningRequired && !accountConfirmed) {
      setFormError("请先勾选确认已在目标应用核对当前账号与目标会话归属");
      return;
    }
    const token = begin("bind");
    if (token === null) return;
    const seq = sessionSeqRef.current;
    setFormError(null);
    setNotice(null);
    setActionError(null);
    const request: LinkBindInput = {
      sessionUid: uid,
      expectedGeneration: binding ? binding.generation : null,
      deviceId,
      app: subApp,
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: newTarget ? null : selectedTarget!.nativeId,
      title: title.trim(),
      tier,
      mode,
      ...(model && !targetModelInvalid ? { model } : {}),
      keepContext,
    };
    const res = await bindLink(request);
    end(token);
    if (!aliveRef.current || seq !== sessionSeqRef.current) return;
    if (!res.ok) {
      setFormError(res.message);
      return;
    }
    applyBinding(res.data.binding);
    setNotice(`已保存绑定（代次 ${res.data.binding.generation}），不会自动发送测试消息。`);
    targetsReqRef.current++;
    autoTierRef.current = entryIdentity;
    setQuery("");
    setTargets(null);
    setTargetsComplete(true);
    setTargetsError(null);
    setSelectedNativeId(null);
    setNewTarget(false);
    setTitle("");
    setTier("");
    setTierNote(null);
    modelRef.current = "";
    setModel("");
    setModelStale(null);
    setAccountConfirmed(false);
    setFormError(null);
  };

  const cancelConfirm = (): void => {
    setConfirm(null);
  };

  if (!hasUid) {
    return (
      <section className="sfal-panel" aria-label="智能体接续">
        <style>{AGENT_LINK_PANEL_CSS}</style>
        <header className="sfal-head"><h3>会话接续</h3></header>
        <p className="sfal-warn">尚未选择会话，无法读取接续绑定。</p>
      </section>
    );
  }

  const statusView = binding ? linkBindingStatusView(binding.status, binding.app) : null;
  const deviceLabel = (id: string): string => {
    const list = catalog && Array.isArray(catalog.devices) ? catalog.devices : [];
    if (id === LINK_LOCAL_DEVICE && !list.some((item) => item.deviceId === id)) return "本机";
    return list.find((item) => item.deviceId === id)?.label || id;
  };
  const busy = catalogLoading || bindingLoading || action !== null;
  const primaryLabel = action === "bind" ? "正在保存绑定…" : binding ? "确认切换并保存" : "确认绑定";

  return (
    <section className="sfal-panel" aria-label="智能体接续" aria-busy={busy}>
      <style>{AGENT_LINK_PANEL_CSS}</style>
      <header className="sfal-head">
        <h3><Stamp name="link" size={18}/> 会话接续</h3>
        <p className="sfal-hint">让这轮会话接到你选定的智能体。默认本机、本体；只有点击确认后才会保存。</p>
        <p className="sfal-hint">外部接续需要先显式探测并完成程序/配置域核验；官方账号是否有公开核验依据会在下方单独标明；打开这里只读取已有结果，不会启动应用。</p>
      </header>
      {notice && <p role="status" className="sfal-ok">{notice}</p>}
      {formError && <div role="alert" className="sfal-alert">{formError}</div>}
      {catalogError && (
        <div role="alert" className="sfal-alert">
          <p>读取应用失败：{catalogError}</p>
          <button type="button" onClick={() => { if (action === null && hasUid) void loadCatalog(uid, deviceId); }} disabled={action !== null}>重新读取应用</button>
        </div>
      )}

      <div className="sfal-card" aria-label="当前绑定">
        <div className="sfal-card-head">
          <h4>当前绑定</h4>
          <div className="sfal-actions">
            {bindingAccountAssurance?.level === "unverified" && (
              <span className="sfal-badge" data-tone="warn">官方账号未核</span>
            )}
            {binding && statusView && <span className="sfal-badge" data-tone={statusView.tone}>{statusView.text}</span>}
            <button type="button" onClick={() => { if (action === null && hasUid) void loadBinding(uid, true); }} disabled={action !== null || bindingLoading}>
              {bindingLoading ? "读取中…" : "刷新绑定"}
            </button>
          </div>
        </div>
        {bindingLoading && <p className="sfal-hint">正在读取实际绑定…</p>}
        {bindingError && (
          <div role="alert" className="sfal-alert">
            <p>读取绑定失败：{bindingError}</p>
            <button type="button" onClick={() => { if (action === null && hasUid) void loadBinding(uid, true); }} disabled={action !== null}>重新读取绑定</button>
          </div>
        )}
        {!bindingLoading && !bindingError && bindingLoaded && !binding && (
          <p className="sfal-hint">当前为本机本体：尚未绑定外部智能体，本机原生处理。外部绑定只保存接续意图，不会自动发送消息。</p>
        )}
        {binding && !bindingError && (
          <>
            {statusView
              ? <p className="sfal-hint">发送状态：{statusView.text}。（来自原端返回的状态，不代表本轮已发送。）</p>
              : (
                <p className="sfal-warn">
                  绑定状态：<code>{binding.status || "未提供"}</code>。尚未确认发送状态，不会自动重试、重建或降级。
                </p>
              )}
            {bindingAccountAssurance?.level === "unverified" && (
              <p className="sfal-warn" role="note">{bindingAccountAssurance.warning}</p>
            )}
            <dl className="sfal-facts">
              <div><dt>应用</dt><dd>{linkAppDisplayName(binding.app)}</dd></div>
              <div><dt>设备</dt><dd>{deviceLabel(binding.deviceId)} <code>{binding.deviceId}</code></dd></div>
              <div><dt>接续方式</dt><dd>{LINK_MODE_LABEL[binding.mode] ?? binding.mode}</dd></div>
              <div><dt>接续档位</dt><dd>{LINK_TIER_LABEL[binding.tier] ?? binding.tier}</dd></div>
              <div><dt>会话标题</dt><dd>{binding.title || "未命名"}</dd></div>
              <div><dt>原端标识</dt><dd className="sfal-mono">{binding.nativeId ?? "尚未创建（发送时创建）"}</dd></div>
              <div><dt>配置域（非账号）</dt><dd className="sfal-mono">{binding.profileId}</dd></div>
              <div><dt>工作区</dt><dd className="sfal-mono">{binding.workspace}</dd></div>
              <div><dt>目标模型</dt><dd>{binding.model || "由目标应用决定"}</dd></div>
              <div><dt>保留上下文</dt><dd>{binding.keepContext ? "是（可清除，清除后不可恢复）" : "否"}</dd></div>
              <div><dt>代次</dt><dd>{binding.generation}</dd></div>
              <div><dt>状态原值</dt><dd className="sfal-mono">{binding.status || "—"}</dd></div>
            </dl>
            <p className="sfal-hint">
              可恢复范围：SuperFish 只保留本会话用于接续的上下文，原会话始终由原应用管理。清除只删除 SuperFish 留存内容并关闭留存，目标配置保留，清除后不可恢复；解除绑定才会断开对应关系并回到本体，不会删除原会话，也不影响项目岗位。
            </p>
            <div className="sfal-actions">
              <button
                type="button"
                onClick={() => void readObserve()}
                disabled={!binding.nativeId || action !== null || !bindingKnown}
              >
                {observeLoading ? "正在读取原会话…" : "只读查看原会话近况"}
              </button>
              <button
                type="button"
                style={{ fontSize: 15 }}
                onClick={openSpectateWindow}
                disabled={!binding.nativeId || !bindingKnown}
              >
                在旁观窗打开
              </button>
              {confirm !== "unbind" && (
                <button
                  type="button"
                  ref={unbindTriggerRef}
                  onClick={() => { cancelFocusRef.current = "unbind"; setConfirm("unbind"); setActionError(null); }}
                  disabled={action !== null || !bindingKnown}
                >
                  解除绑定
                </button>
              )}
              {confirm === "unbind" && (
                <span
                  className="sfal-confirm"
                  role="group"
                  aria-label="确认解除绑定"
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && action === null) {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelConfirm();
                    }
                  }}
                >
                  <span>确定解除？不会删除原会话。</span>
                  <button ref={confirmUnbindRef} type="button" className="sfal-danger" onClick={() => void runBindingAction("unbind")} disabled={action !== null}>
                    {action === "unbind" ? "正在解除…" : "确认解除"}
                  </button>
                  <button type="button" onClick={cancelConfirm} disabled={action !== null}>取消</button>
                </span>
              )}
              {confirm !== "clear" && (
                <button
                  type="button"
                  ref={clearTriggerRef}
                  onClick={() => { cancelFocusRef.current = "clear"; setConfirm("clear"); setActionError(null); }}
                  disabled={action !== null || !bindingKnown}
                >
                  清除留存内容
                </button>
              )}
              {confirm === "clear" && (
                <span
                  className="sfal-confirm"
                  role="group"
                  aria-label="确认清除留存内容"
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && action === null) {
                      event.preventDefault();
                      event.stopPropagation();
                      cancelConfirm();
                    }
                  }}
                >
                  <span>仅清除 SuperFish 留存内容并关闭留存；目标绑定保留，清除后不可恢复，不会删除原会话。</span>
                  <button ref={confirmClearRef} type="button" className="sfal-danger" onClick={() => void runBindingAction("clear")} disabled={action !== null}>
                    {action === "clear" ? "正在清除…" : "确认清除"}
                  </button>
                  <button type="button" onClick={cancelConfirm} disabled={action !== null}>取消</button>
                </span>
              )}
            </div>
            {!binding.nativeId && <p className="sfal-hint">尚未创建原端会话，暂只能保存接续意图，不能只读旁观。</p>}
            {actionError && <div role="alert" className="sfal-alert">{actionError}</div>}
            {observeError && <div role="alert" className="sfal-alert">{observeError}</div>}
            {observeTurns !== null && (
              <div className="sfal-observe" aria-label="原会话近况（只读）">
                <h4>原会话近况（只读）</h4>
                {observeTurns.length === 0
                  ? <p className="sfal-hint">没有可显示的对话。</p>
                  : (
                    <ol>
                      {observeTurns.map((turn, index) => (
                        <li key={`${turn.eventId || "turn"}-${index}`}>
                          <span className="sfal-role">{turn.role === "user" ? "用户" : turn.role === "assistant" ? "助手" : "其他"}</span>
                          <p>{turn.text}</p>
                        </li>
                      ))}
                    </ol>
                  )}
                <p className="sfal-hint">只读旁观：不写回语料，不重放，也不发送任何消息。</p>
              </div>
            )}
          </>
        )}
      </div>

      <div className="sfal-card" aria-label="选择接续目标">
        <h4>{binding ? "更换或重新绑定" : "选择接续目标"}</h4>
        <div className="sfal-grid">
          <label className="sfal-label">设备
            <select aria-label="目标设备" value={deviceId} onChange={(event) => changeDevice(event.target.value)} disabled={action !== null && action !== "wb-pair"}>
              {devices.map((device) => {
                const state = deviceOnlineState(device);
                const isLocal = device.deviceId === LINK_LOCAL_DEVICE;
                const stateLabel = state === "online" ? "在线" : state === "unverified" ? "待核验" : "离线";
                return (
                  <option key={device.deviceId} value={device.deviceId} disabled={!isLocal && state === "offline"}>
                    {device.label || device.deviceId}
                    {isLocal ? "（本机）" : `（${stateLabel}）`}
                  </option>
                );
              })}
            </select>
          </label>
          <label className="sfal-label">应用
            <select aria-label="目标应用" value={app} onChange={(event) => changeApp(event.target.value)} disabled={action !== null && action !== "wb-pair"}>
              {LINK_APP_DEFINITIONS.map((definition) => (
                <option key={definition.app} value={definition.app}>{definition.label}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="sfal-actions">
          <button type="button" onClick={() => void probeDevice()} disabled={action !== null || !hasUid}>
            {action === "probe" ? "正在探测当前设备…" : "探测当前设备应用"}
          </button>
          <span className="sfal-hint">只有点击后才会探测；会带上本会话标识，以便按来源工作区核实目标，不会自动保存绑定。</span>
        </div>
        {probeError && (
          <div role="alert" className="sfal-alert">
            <p>探测当前设备失败：{probeError}</p>
            <button type="button" onClick={() => void probeDevice()} disabled={action !== null}>重新探测</button>
          </div>
        )}
        {subApp === "workbuddy" && external && (
          <div className="sfal-card sfal-wb-pair" aria-label="WorkBuddy 本机连接器">
            <h4>连接 WorkBuddy（本机连接器）</h4>
            <p className="sfal-hint">
              让 WorkBuddy 的一个专用会话帮我们接单。配置由 WorkBuddy 自己写入，你只需要：复制第 1 步指令让它配置并点「信任」，再在它的新会话里发第 2 步口令，回来看状态灯变绿就能绑定发任务。SuperFish 不会替你改 WorkBuddy 文件，也不会在你绑定前发任何消息。
            </p>
            <div className="sfal-wb-step" aria-label="第 1 步：配置并点信任">
              <p className="sfal-wb-step-title">第 1 步 · 配置并点「信任」</p>
              {wbState !== "ready" && (
                <div className="sfal-actions">
                  <button
                    type="button"
                    className="sfal-primary"
                    onClick={() => void requestWorkbuddyConfig()}
                    disabled={action !== null || !hasUid}
                  >
                    {action === "wb-pair" ? "正在生成接入指令…" : "生成接入指令"}
                  </button>
                </div>
              )}
              {workbuddyPairingError && <div role="alert" className="sfal-alert">{workbuddyPairingError}</div>}
              {wbOnlineNotice && <p role="status" className="sfal-ok">{wbOnlineNotice}</p>}
              {workbuddyPairing && (
                <>
                  <div className="sfal-actions">
                    <button
                      type="button"
                      className="sfal-primary"
                      onClick={() => void handleWorkbuddyCopy("setup", workbuddyPairing.setupPrompt)}
                    >
                      复制配置指令（第 1 步）
                    </button>
                    {copiedKind === "setup" && <span role="status" className="sfal-wb-copy-note">已复制</span>}
                  </div>
                  <p className="sfal-hint">
                    有效期至 {new Date(workbuddyPairing.expiresAt).toLocaleTimeString()}（剩余约 {Math.max(0, Math.ceil((workbuddyPairing.expiresAt - Date.now()) / 60000))} 分钟）。配对码 10 分钟内有效；未配对前重复生成配对码不变。
                  </p>
                  <ol>
                    <li>把配置指令发给 WorkBuddy 里任意一个现有会话，让它写入配置。</li>
                    <li>按它的提示去连接器列表对 <code>superfish-link</code> 点「信任」——这一步只能你本人点，AI 代替不了（入口参考：「专家 · 技能 · 连接器 → 连接器 → 自定义连接器」，或输入框左下角 + → MCP）。</li>
                    <li>点完「信任」后新建一个 WorkBuddy 会话，进入第 2 步。</li>
                  </ol>
                </>
              )}
            </div>
            <div className="sfal-wb-step" aria-label="第 2 步：新会话配对接单并检查状态">
              <p className="sfal-wb-step-title">第 2 步 · 新会话配对接单并检查状态</p>
              <div className="sfal-actions">
                <button
                  type="button"
                  onClick={() => { if (workbuddyPairing) void handleWorkbuddyCopy("pair", workbuddyPairing.pairRunPrompt); }}
                  disabled={!workbuddyPairing}
                >
                  复制配对接单口令（第 2 步）
                </button>
                {copiedKind === "pair" && <span role="status" className="sfal-wb-copy-note">已复制</span>}
              </div>
              {!workbuddyPairing && (
                <p className="sfal-hint">先完成第 1 步点「生成接入指令」，再复制配对接单口令。</p>
              )}
              <p className="sfal-hint">
                在点完「信任」后新开的 WorkBuddy 会话里，粘贴发送这段口令（也可以直接复制 WorkBuddy 刚才在回复末尾给你的那段，内容完全一样）。它会自己完成配对并开始循环接单。
              </p>
              <div role="status" aria-live="polite" className="sfal-wb-status" data-wb-state={wbState}>
                {wbState === "ready" && (
                  <>
                    <strong>状态：已连接，WorkBuddy 正在接单</strong>
                    <p className="sfal-hint">现在可以在下方选择连接器目标并绑定发送任务；若 WorkBuddy 那边停止了领取，可再点「检查连接状态」确认。</p>
                  </>
                )}
                {wbState === "paired-idle" && (
                  <>
                    <strong>状态：已配对，但专用会话当前没在接单</strong>
                    <p className="sfal-hint">把下面这段口令发回已配对的那个 WorkBuddy 会话，让它恢复循环接单，然后再点「检查连接状态」。</p>
                    {workbuddyPairing && (
                      <div className="sfal-actions">
                        <button
                          type="button"
                          onClick={() => { if (workbuddyPairing) void handleWorkbuddyCopy("reconnect", workbuddyPairing.reconnectPrompt); }}
                        >
                          复制继续接单口令
                        </button>
                        {copiedKind === "reconnect" && <span role="status" className="sfal-wb-copy-note">已复制</span>}
                      </div>
                    )}
                    {!workbuddyPairing && (
                      <p className="sfal-hint">继续接单口令需要先完成第 1 步点「生成接入指令」才能拿到；也可以把第 2 步口令再发给已配对的 WorkBuddy 会话。</p>
                    )}
                  </>
                )}
                {wbState === "unpaired" && (
                  <>
                    <strong>状态：待配对接单</strong>
                    <p className="sfal-hint">完成第 1、2 步并等 WorkBuddy 回复已开始接单后，点下方「检查连接状态」。</p>
                  </>
                )}
              </div>
              {wbProbeFailureDetail && <p className="sfal-hint">检查失败：{wbProbeFailureDetail}</p>}
              <div className="sfal-actions">
                <button
                  type="button"
                  onClick={() => void checkWorkbuddyStatus()}
                  disabled={!hasUid || wbChecking}
                >
                  {wbChecking ? "正在检查连接状态…" : "检查连接状态"}
                </button>
                <span className="sfal-hint">只在你点击时检查一次，不会自动轮询。</span>
              </div>
              {copyError && <p role="alert" className="sfal-warn">{copyError}</p>}
            </div>
            {workbuddyPairing && (
              <details className="sfal-wb-manual">
                <summary>手动查看配置与配对码（备用）</summary>
                <div className="sfal-wb-manual-body">
                  <dl className="sfal-facts">
                    <div><dt>一次性配对码</dt><dd><code>{workbuddyPairing.code}</code></dd></div>
                    <div><dt>配置文件</dt><dd><code>{workbuddyPairing.mcpConfigPath}</code></dd></div>
                    <div><dt>来源工作区</dt><dd className="sfal-mono">{workbuddyPairing.workspace}</dd></div>
                  </dl>
                  <p className="sfal-hint">配置文件路径末尾的文件名是 <code>mcp.json</code>（不带点，不要写成 <code>.mcp.json</code>）。</p>
                  <div className="sfal-actions">
                    <button type="button" onClick={() => void handleWorkbuddyCopy("code", workbuddyPairing.code)}>复制配对码</button>
                    {copiedKind === "code" && <span role="status" className="sfal-wb-copy-note">已复制</span>}
                  </div>
                  <pre className="sfal-code">{workbuddyPairing.mcpJson}</pre>
                  <div className="sfal-actions">
                    <button type="button" onClick={() => void handleWorkbuddyCopy("mcp", workbuddyPairing.mcpJson)}>复制 MCP JSON</button>
                    {copiedKind === "mcp" && <span role="status" className="sfal-wb-copy-note">已复制</span>}
                  </div>
                  <p className="sfal-hint">手动编辑 <code>mcp.json</code> 时，请只把 <code>mcpServers</code> 里的 <code>superfish-link</code> 这一项合并进去，保留其它已有服务，保存后仍需你本人点「信任」。</p>
                </div>
              </details>
            )}
          </div>
        )}
        {(subApp === "antigravity" || subApp === "zcode") && external && deviceId === LINK_LOCAL_DEVICE && (
          <details className="sfal-card sfal-bridge-card" data-testid="session-bridge-fallback">
            <summary>备选：让当前会话自己配置 MCP 接单</summary>
            <p className="sfal-hint">
              平时推荐用上面的直接连接（不用装东西）。只有当你想让 {subApp === "antigravity" ? "Antigravity" : "ZCode"} 里正在聊的这个会话自己接单干活时，才用这个备选方式：它会自己往自己的全局 MCP 配置里加一个小桥接服务。
            </p>
            <div className="sfal-bridge-step" aria-label="第 1 步：生成并复制接入指令">
              <p className="sfal-bridge-step-title">第 1 步 · 生成并复制接入指令</p>
              {sbState !== "online" && (
                <div className="sfal-actions">
                  <button
                    type="button"
                    className="sfal-primary"
                    onClick={() => void requestSessionBridgeConfig()}
                    disabled={!hasUid || sbBusy}
                  >
                    {sbBusy ? "正在生成接入指令…" : "生成 MCP 接入指令"}
                  </button>
                </div>
              )}
              {sessionBridgeError && <div role="alert" className="sfal-alert">{sessionBridgeError}</div>}
              {sessionBridgeNotice && <p role="status" className="sfal-ok">{sessionBridgeNotice}</p>}
              {sessionBridgeGuide && (
                <>
                  <div className="sfal-actions">
                    <button
                      type="button"
                      className="sfal-primary"
                      onClick={() => { if (sessionBridgeGuide) void handleBridgeCopy("setup", sessionBridgeGuide.setupPrompt); }}
                    >
                      复制接入指令（第 1 步）
                    </button>
                    {bridgeCopiedKind === "setup" && <span role="status" className="sfal-bridge-copy-note">已复制</span>}
                  </div>
                  <p className="sfal-hint">
                    有效期至 {new Date(sessionBridgeGuide.expiresAt).toLocaleTimeString()}（剩余约 {Math.max(0, Math.ceil((sessionBridgeGuide.expiresAt - Date.now()) / 60000))} 分钟）。配对码 10 分钟内有效；未配对前重复生成配对码不变。
                  </p>
                  <ul>
                    <li>把第 1 步指令发到 {subApp === "antigravity" ? "Antigravity" : "ZCode"} 里正在聊的这个会话，让它把本地 stdio MCP「{sessionBridgeGuide.mcpName}」加进用户级全局配置。</li>
                    <li>界面入口：{sessionBridgeGuide.uiEntry}</li>
                    <li>生效规则：{sessionBridgeGuide.activationNote}</li>
                  </ul>
                </>
              )}
            </div>
            <div className="sfal-bridge-step" aria-label="第 2 步：配对接单并检查状态">
              <p className="sfal-bridge-step-title">第 2 步 · 配对接单并检查状态</p>
              <div className="sfal-actions">
                <button
                  type="button"
                  onClick={() => { if (sessionBridgeGuide) void handleBridgeCopy("pair", sessionBridgeGuide.pairRunPrompt); }}
                  disabled={!sessionBridgeGuide}
                >
                  复制配对接单口令（第 2 步）
                </button>
                {bridgeCopiedKind === "pair" && <span role="status" className="sfal-bridge-copy-note">已复制</span>}
              </div>
              <p className="sfal-hint">
                {subApp === "zcode"
                  ? "ZCode 修改配置后必须重启会话或客户端，新工具出现后把这段口令发到新会话；10 分钟有效期内配对码仍可用。"
                  : "如果当前会话此刻已经能调用 bridge_pair，就直接把这段口令发给它配对接单；如果还不能调用，先按第 1 步的生效规则确认启用或新开会话，再发送。"}
              </p>
              <div role="status" aria-live="polite" className="sfal-bridge-status" data-sb-state={sbState}>
                <strong>
                  {sbState === "online"
                    ? "状态：已连接，专用会话正在接单"
                    : sbState === "paired-idle"
                      ? "状态：已配对，但专用会话当前没在接单"
                      : "状态：待配对接单"}
                </strong>
                {sessionBridgeDetail && <p className="sfal-hint">{sessionBridgeDetail}</p>}
                {sbState === "paired-idle" && (
                  <div className="sfal-actions">
                    <button
                      type="button"
                      onClick={() => { if (sessionBridgeGuide) void handleBridgeCopy("resume", sessionBridgeGuide.resumePrompt); }}
                      disabled={!sessionBridgeGuide}
                    >
                      复制继续接单口令
                    </button>
                    {bridgeCopiedKind === "resume" && <span role="status" className="sfal-bridge-copy-note">已复制</span>}
                  </div>
                )}
                {sbState === "paired-idle" && !sessionBridgeGuide && (
                  <p className="sfal-hint">继续接单口令需要先点第 1 步的「生成 MCP 接入指令」才能拿到；也可以把第 2 步口令再发给已配对的目标会话。</p>
                )}
              </div>
              <div className="sfal-actions">
                <button
                  type="button"
                  onClick={() => void checkSessionBridgeStatus()}
                  disabled={!hasUid || sbChecking}
                >
                  {sbChecking ? "正在检查连接状态…" : "检查连接状态"}
                </button>
                <span className="sfal-hint">只在你点击时检查一次，不会自动轮询。</span>
              </div>
              {bridgeCopyError && <p role="alert" className="sfal-warn">{bridgeCopyError}</p>}
            </div>
            <details className="sfal-bridge-manual">
              <summary>手动配置与重置（备用）</summary>
              <div className="sfal-bridge-manual-body">
                {sessionBridgeGuide ? (
                  <>
                    <dl className="sfal-facts">
                      <div><dt>一次性配对码</dt><dd><code>{sessionBridgeGuide.code}</code></dd></div>
                      <div><dt>配置文件</dt><dd><code>{sessionBridgeGuide.mcpConfigPath}</code></dd></div>
                      <div><dt>来源工作区</dt><dd className="sfal-mono">{sessionBridgeGuide.workspace}</dd></div>
                    </dl>
                    <div className="sfal-actions">
                      <button type="button" onClick={() => { if (sessionBridgeGuide) void handleBridgeCopy("code", sessionBridgeGuide.code); }}>复制配对码</button>
                      {bridgeCopiedKind === "code" && <span role="status" className="sfal-bridge-copy-note">已复制</span>}
                    </div>
                    <pre className="sfal-code">{sessionBridgeGuide.mcpJson}</pre>
                    <div className="sfal-actions">
                      <button type="button" onClick={() => { if (sessionBridgeGuide) void handleBridgeCopy("mcp", sessionBridgeGuide.mcpJson); }}>复制 MCP JSON</button>
                      {bridgeCopiedKind === "mcp" && <span role="status" className="sfal-bridge-copy-note">已复制</span>}
                    </div>
                    <p className="sfal-hint">
                      手动合并配置时只新增或更新 <code>{sessionBridgeGuide.mcpName}</code> 这一项：Antigravity 放在 <code>mcpServers</code> 下；ZCode 放在 <code>mcp.servers</code> 下。保留其它已有服务，严禁整文件覆盖。
                    </p>
                  </>
                ) : (
                  <p className="sfal-hint">先生成 MCP 接入指令，这里才会显示配对码、配置文件路径与 MCP JSON。</p>
                )}
                <div className="sfal-actions">
                  <button
                    type="button"
                    className="sfal-danger"
                    onClick={() => void resetSessionBridgeConfig()}
                    disabled={sbResetting}
                  >
                    {sbResetting ? "正在重置…" : "重置此桥接配对"}
                  </button>
                </div>
                <p className="sfal-hint">重置只清除 SuperFish 侧这条桥接的配对状态与等待租约，不会改目标应用的 MCP 配置文件；需要重新配对时再生成新的接入指令。</p>
              </div>
            </details>
            <div className="sfal-bridge-step" aria-label="快捷任务委派">
              <p className="sfal-bridge-step-title">快捷任务委派</p>
              <textarea
                aria-label="MCP 桥接任务内容"
                value={sbTaskText}
                onChange={(event) => setSbTaskText(event.target.value)}
                rows={3}
                placeholder="给这个正在接单的目标会话写一句话任务…"
              />
              <div className="sfal-actions">
                <button
                  type="button"
                  className="sfal-primary"
                  onClick={() => void sendSessionBridgeTaskNow()}
                  disabled={!(sbState === "online" && sbTaskText.trim().length > 0 && !sbSending)}
                >
                  发送任务到当前会话
                </button>
                {sbSending && <span role="status" className="sfal-hint">正在等待目标会话回复…</span>}
              </div>
              {sbState !== "online" && <p className="sfal-hint">状态变绿后才能发送任务</p>}
              {sbResult && (
                <div className="sfal-bridge-result" aria-live="polite">
                  {sbResult.status === "completed"
                    ? (
                      <>
                        <pre className="sfal-code">{sbResult.reply}</pre>
                        <p className="sfal-hint">来自目标会话的外部回复，请核对后使用；系统不会自动重发。</p>
                      </>
                    )
                    : <p className="sfal-warn">{bridgeResultText(sbResult)}</p>}
                </div>
              )}
            </div>
          </details>
        )}
        {app === "chatgpt" && (
          <fieldset className="sfal-fieldset">
            <legend>ChatGPT 能力</legend>
            <div className="sfal-modes">
              <label>
                <input type="radio" name={`${nameBase}-sub`} aria-label="普通聊天" checked={subApp === "chatgpt"} onChange={() => changeSub("chatgpt")} disabled={action !== null} />
                <span>普通聊天</span>
              </label>
              <label>
                <input type="radio" name={`${nameBase}-sub`} aria-label="包内 Codex" checked={subApp === "codex"} onChange={() => changeSub("codex")} disabled={action !== null} />
                <span>包内 Codex</span>
              </label>
            </div>
          </fieldset>
        )}
        <fieldset className="sfal-fieldset">
          <legend>接续方式</legend>
          <div className="sfal-modes">
            <label>
              <input type="radio" name={`${nameBase}-mode`} aria-label="本体" checked={mode === "self"} onChange={() => changeMode("self")} disabled={action !== null} />
              <span>本体（不接外部绑定）</span>
            </label>
            <label>
              <input type="radio" name={`${nameBase}-mode`} aria-label="默认指挥" checked={mode === "command"} onChange={() => changeMode("command")} disabled={action !== null || !commandReady} />
              <span>默认指挥{!commandReady && <span className="sfal-inline-hint">当前未确认可用</span>}</span>
            </label>
            <label>
              <input type="radio" name={`${nameBase}-mode`} aria-label="程序直传" checked={mode === "direct"} onChange={() => changeMode("direct")} disabled={action !== null || !directReady} />
              <span>程序直传{!directReady && <span className="sfal-inline-hint">当前未确认可用</span>}</span>
            </label>
          </div>
        </fieldset>

        {external && (
          <>
            <div className="sfal-card" aria-label="当前所选能力">
              <div className="sfal-card-head">
                <strong>{linkAppDisplayName(subApp)}</strong>
                {entry && (
                  <span className="sfal-chip">
                    {entry.installed === true ? "已发现" : entry.installed === false ? "未发现" : "尚未确认"}
                  </span>
                )}
              </div>
              {catalogLoading && <p className="sfal-hint">正在读取应用证据…</p>}
              {!catalogLoading && !catalogError && !entry && (
                <p className="sfal-warn">尚未读取到该能力的探测结果。请点击上方「探测当前设备应用」，或到「设置 → 设备与 Agent」探测或校正本机程序位置。</p>
              )}
              {entry && (
                <>
                  <p className="sfal-hint">
                    {entry.detail || (entry.installed === true ? "已发现应用" : entry.installed === false ? "未发现应用" : "安装状态尚未确认")}
                    {entry.version ? ` · 版本 ${entry.version}` : ""}
                  </p>
                  {entry.executable && <p className="sfal-hint sfal-mono sfal-path">程序：{shortLinkPath(entry.executable)}</p>}
                  {scope && (
                    <p className="sfal-hint">
                      程序/配置域：已核实（可绑定；profileId 是配置域标识，不是账号） · profileId <code>{scope.profileId}</code> · 工作区 <code>{scope.workspace}</code>
                    </p>
                  )}
                  <p className="sfal-hint">官方账号：{officialAccountText}</p>
                  {!scope && (
                    <p className="sfal-warn">
                      尚未完成程序/配置域核验，暂时不能绑定。
                      {entry.installed === false ? "应用尚未发现。" : "请点击上方「探测当前设备应用」核实本机与来源工作区，或到设置中校正本机程序位置。"}
                    </p>
                  )}
                  <ul className="sfal-tier-list" aria-label={`${linkAppDisplayName(subApp)} 四档能力`}>
                    {LINK_TIER_ORDER.map((tierKey) => {
                      const evidence = linkTierEvidence(entry, tierKey);
                      return (
                        <li key={tierKey}>
                          <span className="sfal-tier-name">{LINK_TIER_LABEL[tierKey]}</span>
                          <span className="sfal-tier-ev" data-evidence={evidence}>
                            {evidence === "available" ? "可用" : `${LINK_EVIDENCE_LABEL[evidence]}：${LINK_EVIDENCE_REASON[evidence]}`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                  {tierGuide && (
                    <p className="sfal-hint" aria-label={`${linkAppDisplayName(subApp)} 已验证档位候选`}>
                      {tierGuide.verified.length > 0
                        ? `按顺序核查四档后，已验证可用的候选：${tierGuide.verified.map((verifiedTier) => LINK_TIER_LABEL[verifiedTier]).join("、")}。可手动选择；其余档位不会自动降级或顶替。`
                        : "按顺序核查四档后，当前没有已验证可用的档位；可回到本体，或重新探测后再选择。"}
                    </p>
                  )}
                  <p className="sfal-hint">能力标记：{linkCapabilityNotes(entry).join(" · ")}</p>
                  <label className="sfal-label">接续档位
                    <select
                      aria-label="接续档位"
                      value={tier}
                      onChange={(event) => { setTier(event.target.value as LinkTier | ""); setFormError(null); setNotice(null); }}
                      disabled={!scope || action !== null}
                    >
                      <option value="">请选择已验证的能力</option>
                      {LINK_TIER_ORDER.map((tierKey) => {
                        const evidence = linkTierEvidence(entry, tierKey);
                        return (
                          <option key={tierKey} value={tierKey} disabled={evidence !== "available"}>
                            {LINK_TIER_LABEL[tierKey]}（{evidence === "available" ? "可用" : LINK_EVIDENCE_LABEL[evidence]}）
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  {tierNote && <p className={tierNote.startsWith("建议档位：") ? "sfal-hint" : "sfal-warn"}>{tierNote}</p>}
                  {!tier && entry.recommended && linkTierEvidence(entry, entry.recommended) !== "available" && (
                    <p className="sfal-hint">只有经过核实可用的档位才能保存；你也可以先回本体，或点击上方「探测当前设备应用」重新核实。</p>
                  )}
                  {(targetModels.length > 0 || staleModelName !== null) && (
                    <label className="sfal-label">目标模型（可选）
                      <select
                        aria-label="目标模型"
                        value={staleModelName !== null ? "__stale_model__" : model}
                        onChange={(event) => {
                          const next = event.target.value;
                          if (next === "__stale_model__") return;
                          modelRef.current = next;
                          setModel(next);
                          setModelStale(null);
                          setFormError(null);
                          setNotice(null);
                        }}
                        disabled={action !== null}
                      >
                        {staleModelName !== null
                          ? <option value="__stale_model__" disabled>请重新选择目标模型（原选择「{staleModelName}」已失效）</option>
                          : <option value="">由目标应用决定</option>}
                        {staleModelName !== null && <option value="">明确选择：由目标应用决定</option>}
                        {targetModels.map((item) => (
                          <option key={item} value={item}>{item}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  {staleModelName !== null && (
                    <p className="sfal-warn" role="alert">
                      目标模型「{staleModelName}」已失效并清除；请重新选择，或明确选择「由目标应用决定」后再确认绑定（不会静默改发默认）。
                    </p>
                  )}

                  <div className="sfal-grid">
                    <label className="sfal-label">查找原会话
                      <input
                        type="text"
                        aria-label="查找原会话"
                        placeholder="标题或关键词"
                        value={query}
                        onChange={(event) => {
                          setQuery(event.target.value);
                          setSelectedNativeId(null);
                          setNewTarget(false);
                          setTitle("");
                          setFormError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.key !== "Enter") return;
                          event.preventDefault();
                          void lookupTargets();
                        }}
                        disabled={!scope || action !== null}
                      />
                    </label>
                    <div style={{ display: "flex", alignItems: "flex-end" }}>
                      <button type="button" onClick={() => void lookupTargets()} disabled={!scope || action !== null}>
                        {action === "targets" ? "正在查找…" : "查找目标"}
                      </button>
                    </div>
                  </div>
                  <p className="sfal-hint">只在当前设备、当前应用的已有工作区里查找，不会在查找时创建会话。</p>
                  {targetsError && (
                    <div role="alert" className="sfal-alert">
                      <p>查找原会话失败：{targetsError}</p>
                      <button type="button" onClick={() => void lookupTargets()} disabled={!scope || action !== null}>重新查找</button>
                    </div>
                  )}
                  {targetsLoading && <p className="sfal-hint">正在查找原会话…</p>}
                  {targets !== null && !targetsLoading && !targetsError && (
                    <>
                      {!targetsComplete && (
                        <p className="sfal-warn">列表不完整：这里只显示当前能核实的目标；列表缺项不能说明会话已删除。</p>
                      )}
                      {targets.length === 0
                        ? <p className="sfal-hint">没有匹配的原会话。可明确选择「新建目标」，不会自动新建。</p>
                        : (
                          <div className="sfal-targets" role="group" aria-label="原会话候选">
                            {targets.map((target) => (
                              <button
                                key={target.nativeId}
                                type="button"
                                className="sfal-target"
                                aria-pressed={!newTarget && selectedNativeId === target.nativeId}
                                onClick={() => pickTarget(target)}
                                disabled={action !== null}
                              >
                                <strong>{target.title || "未命名会话"}</strong>
                                <span className="sfal-mono sfal-hint">{shortLinkPath(target.nativeId)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                    </>
                  )}
                  <div className="sfal-actions">
                    <button
                      type="button"
                      aria-pressed={newTarget}
                      onClick={pickNewTarget}
                      disabled={!entry.capabilities?.create || action !== null}
                    >
                      新建目标（只保存意图）
                    </button>
                    {!entry.capabilities?.create && <span className="sfal-hint">该应用当前不支持新建目标。</span>}
                  </div>
                  <p className="sfal-hint">新建只保存接续意图，不先创建会话、不发测试消息；第一次真正发信时才由原端按需创建。</p>
                  {(selectedTarget || newTarget) && (
                    <label className="sfal-label">会话标题
                      <input
                        type="text"
                        aria-label="会话标题"
                        value={title}
                        onChange={(event) => { setTitle(event.target.value); setFormError(null); setNotice(null); }}
                        onKeyDown={(event) => {
                          // Never let Enter inside an embedded project-editor form submit its draft.
                          if (!event.nativeEvent.isComposing && event.key === "Enter") event.preventDefault();
                        }}
                        disabled={action !== null}
                      />
                    </label>
                  )}
                  {newTarget && <p className="sfal-hint">新目标标题将随绑定意图保存；原端会话尚未创建。</p>}
                </>
              )}
            </div>

            {accountWarningRequired && (
              <p className="sfal-warn" role="note">{accountAssurance.warning}</p>
            )}
            <div className="sfal-checks">
              <label>
                <input
                  type="checkbox"
                  aria-label="保留目标级上下文"
                  checked={keepContext}
                  onChange={(event) => setKeepContext(event.target.checked)}
                  disabled={action !== null}
                />
                <span>保留目标级上下文（可清除；只保存接续所需内容，不发送真实消息）</span>
              </label>
              {accountWarningRequired && (
                <label>
                  <input
                    type="checkbox"
                    aria-label="已在目标应用核对当前账号与目标会话归属"
                    checked={accountConfirmed}
                    onChange={(event) => { setAccountConfirmed(event.target.checked); setFormError(null); setNotice(null); }}
                    disabled={action !== null}
                  />
                  <span>已在目标应用核对当前账号与目标会话归属</span>
                </label>
              )}
            </div>
            {blockedReason && action === null && <p className="sfal-hint">{blockedReason}</p>}
            <button type="button" className="sfal-primary" onClick={() => void submitBinding()} disabled={!canBind}>
              {primaryLabel}
            </button>
            <p className="sfal-hint">保存前会带上当前绑定代次，防止旧页面覆盖新的绑定；绑定变更不会影响项目岗位。</p>
          </>
        )}

        {mode === "self" && (
          <div className="sfal-self">
            <p className="sfal-hint">
              本体：本会话由本机原生处理，不建立外部绑定。{binding ? "保存后会解除当前外部绑定。" : "当前已是本体，没有需要保存的绑定。要接续外部智能体，请选择「默认指挥」或「程序直传」。"}
            </p>
            {binding && (
              <button type="button" className="sfal-primary" onClick={() => void submitBinding()} disabled={!canReturnSelf}>
                {action === "unbind" ? "正在返回本体…" : "返回本体（解除外部绑定）"}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export default AgentLinkPanel;
