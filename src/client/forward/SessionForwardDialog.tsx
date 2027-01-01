/**
 * 「转到会话」单职责转发弹窗（IN-2026-12-28-013 / 014 + R-06 目标会话下拉 + R-28 / R-29）。
 *
 * - 只提供「转到会话」：搜索并选择真实会话，然后二选一——
 *   「发送到对话框」：通过宿主官方草稿缝把内容追加写入目标会话输入框草稿并跳转，绝不自动发送；
 *   「直接发送」：调用生产投递接口 `/w24-forward/deliver`（immediateSend），宿主回执 queued/delivered 才算成功。
 * - 目标会话为「触发框 + 悬浮下拉浮层」：浮层通过 portal 挂在 document.body（带 data-sf-portal-root），
 *   position:fixed 跟随触发框定位、空间不足自动向上翻转、列表内部滚动；展开/搜索不撑高弹窗，也不被弹窗滚动容器裁剪。
 * - 绑定联动：选择按真实 sessionUid；已绑定会话显示实际目标/模式/代次。直传只发送选区逐字原文 +
 *   用户明确输入的附言（不加来源、不裁剪、不走会 trim 的 promptSession）；accepted/uncertain 诚实显示，
 *   断线或结果不明时锁定按钮并复用同一 requestId，确保交互不会触发双发。
 * - 视觉对齐 DSH 官方 Modal / Button / 输入行令牌；底部仅两个按钮：次级「直接发送」+ 唯一实心主按钮「发送到对话框」。
 * - 所有弹窗内可读文字字号 >= 15px；写入/投递结果严格诚实（applied/queued/delivered 才报成功，失败留在弹窗如实提示）。
 */
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { CheckMarkIcon, ChevronDownIcon } from "../components/Icons.tsx";
import {
  OverlayOwnerContext,
  overlayZIndexForStackIndex,
  registerOverlayPopup,
  useOverlayStack,
} from "../platform/overlay-manager.ts";
import { readHostDarkFromDom, useOptionalSurfaceScope, zoneToThemeZone } from "../platform/surface-scope.tsx";
import { resolvePalette, tokensToCssVars } from "../theme.ts";
import { useThemeStore } from "../theme-store.ts";
import {
  buildSessionForwardDirectText,
  buildSessionForwardDraftText,
  computeForwardDropdownGeometry,
  filterForwardSessionTargets,
  forwardFailureView,
  formatAgentLinkModeLabel,
  formatAgentLinkTargetLabel,
  formatSessionMetaLabel,
  type ForwardDropdownPosition,
  type ForwardDropdownRect,
  type ForwardSessionTarget,
  type RawForwardSessionRow,
} from "./sessionForwardModel.ts";
import { getForwardLiveHostSnapshot } from "./hostSessionSnapshot.ts";
import { getActiveHostDraftWriter, getHostSessionOpener, type HostDraftWriter } from "./hostDraftWriter.ts";
import {
  isQuotaExceededReason,
  isQuotaLimitText,
  quotaExceededMessage,
} from "../../shared/agent-link-failure-reason.ts";

const NATIVE_FORWARD_MODAL_CSS = [
  ".sf-native-fwd-modal .sf-dialog-body{overflow:visible;}",
  ".sf-native-fwd-body{font-family:var(--sf-font-sans, system-ui, sans-serif);color:var(--sf-ink);}",
  ".sf-native-fwd-body input.sf-native-fwd-input{box-sizing:border-box;width:100%;height:42px;padding:0 12px;border:1px solid var(--sf-border);border-radius:10px;background:var(--sf-surface);box-shadow:none;color:var(--sf-ink);font-size:15px;line-height:22px;font-family:inherit;outline:none;transition:border-color 120ms ease,box-shadow 120ms ease;}",
  ".sf-native-fwd-body input.sf-native-fwd-input:focus{border-color:var(--sf-btn-primary-bg);box-shadow:0 0 0 3px var(--sf-accent-soft);}",
  ".sf-native-fwd-body input.sf-native-fwd-input::placeholder{color:var(--sf-ink-3);}",
  ".sf-native-fwd-source-card{background:var(--sf-bg);border:1px solid var(--sf-hairline,var(--sf-border));border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px;}",
  ".sf-native-fwd-source-top{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:15px;}",
  ".sf-native-fwd-source-tag{font-size:15px;font-weight:600;color:var(--sf-accent);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}",
  ".sf-native-fwd-source-meta{font-size:15px;color:var(--sf-ink-3);flex-shrink:0;}",
  ".sf-native-fwd-source-quote{border-left:3px solid var(--sf-btn-primary-bg);padding-left:10px;font-size:15px;line-height:23px;white-space:pre-wrap;max-height:92px;overflow:hidden;color:var(--sf-ink);overflow-wrap:anywhere;}",
  ".sf-native-fwd-field{display:flex;flex-direction:column;gap:7px;position:relative;}",
  ".sf-native-fwd-field-label{font-size:15px;line-height:20px;font-weight:600;color:var(--sf-ink);display:block;}",
  ".sf-native-fwd-target-row{display:flex;align-items:center;gap:10px;position:relative;}",
  ".sf-native-fwd-body button.sf-native-fwd-trigger{box-sizing:border-box;flex:1 1 auto;min-width:0;height:42px;min-height:42px;padding:0 12px;border:1px solid var(--sf-border);border-radius:10px;background:var(--sf-surface);color:var(--sf-ink);font-size:15px;line-height:22px;font-family:inherit;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;cursor:pointer;outline:none;box-shadow:none;transition:border-color 120ms ease,box-shadow 120ms ease;}",
  ".sf-native-fwd-body button.sf-native-fwd-trigger:hover{border-color:var(--sf-border-strong,var(--sf-accent));}",
  ".sf-native-fwd-body button.sf-native-fwd-trigger:focus-visible,.sf-native-fwd-body button.sf-native-fwd-trigger[aria-expanded='true']{border-color:var(--sf-btn-primary-bg);box-shadow:0 0 0 3px var(--sf-accent-soft);outline:none;}",
  ".sf-native-fwd-trigger-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px;line-height:22px;color:var(--sf-ink);font-weight:500;}",
  ".sf-native-fwd-trigger-text[data-placeholder='true']{color:var(--sf-ink-3);font-weight:400;}",
  ".sf-native-fwd-caret{flex:none;display:inline-flex;align-items:center;line-height:1;color:var(--sf-ink-3);}",
  ".sf-native-fwd-body button.sf-native-fwd-clear{flex:none;height:42px;min-height:42px;padding:0 6px;border:0;border-radius:8px;background:transparent;color:var(--sf-accent);font-size:15px;line-height:22px;font-weight:500;font-family:inherit;cursor:pointer;box-shadow:none;}",
  ".sf-native-fwd-body button.sf-native-fwd-clear:hover:not(:disabled){background:var(--sfr-soft,var(--sf-bg));color:var(--sf-btn-primary-hover-bg);}",
  ".sf-native-fwd-body button.sf-native-fwd-clear:disabled{opacity:.45;cursor:not-allowed;}",
  ".sf-native-fwd-agent{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border-radius:10px;background:var(--sf-bg);border:1px solid var(--sf-hairline,var(--sf-border));font-size:15px;line-height:22px;color:var(--sf-ink-2);}",
  ".sf-native-fwd-status{font-size:15px;line-height:22px;padding:9px 12px;border-radius:10px;}",
  ".sf-native-fwd-dropdown{position:fixed;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;padding:8px;border-radius:12px;background:var(--sf-surface);border:1px solid var(--sf-hairline,var(--sf-border));box-shadow:0 16px 40px rgba(0, 0, 0, 0.14), 0 3px 10px rgba(0, 0, 0, 0.06);overflow:hidden;color:var(--sf-ink);font-family:var(--sf-font-sans, system-ui, sans-serif);font-size:15px;line-height:22px;}",
  ".sf-native-fwd-dropdown[hidden]{display:none;}",
  ".sf-native-fwd-search-wrap{position:relative;flex:none;display:flex;align-items:center;}",
  ".sf-native-fwd-search-icon{position:absolute;left:11px;top:0;bottom:0;display:inline-flex;align-items:center;color:var(--sf-ink-3);pointer-events:none;}",
  ".sf-native-fwd-dropdown input.sf-native-fwd-input{flex:none;height:36px;min-height:36px;padding:0 10px 0 32px;border:1px solid transparent;border-radius:8px;background:var(--sf-bg);font-size:15px;color:var(--sf-ink);}",
  ".sf-native-fwd-dropdown input.sf-native-fwd-input:focus{background:var(--sf-surface);border-color:var(--sf-btn-primary-bg);box-shadow:none;}",
  ".sf-native-fwd-list{display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-height:0;max-height:264px;overflow-y:auto;padding:2px;border-radius:8px;overscroll-behavior:contain;}",
  ".sf-native-fwd-group{display:flex;flex-direction:column;gap:2px;}",
  ".sf-native-fwd-group + .sf-native-fwd-group{margin-top:4px;}",
  ".sf-native-fwd-group-title{padding:6px 10px 4px;font-size:15px;line-height:20px;font-weight:600;color:var(--sf-ink-3);}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item{width:100%;box-sizing:border-box;display:flex;flex-direction:row;align-items:center;gap:10px;text-align:left;padding:8px 10px;border:0;border-radius:9px;background:transparent;cursor:pointer;color:var(--sf-ink);font-family:inherit;outline:none;box-shadow:none;}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item:hover{background:var(--sf-bg);}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item[data-active='true'],.sf-native-fwd-dropdown button.sf-native-fwd-item[data-active='true']:hover{background:var(--sf-bg);}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item[aria-selected='true'],.sf-native-fwd-dropdown button.sf-native-fwd-item[aria-selected='true']:hover,.sf-native-fwd-dropdown button.sf-native-fwd-item[aria-selected='true'][data-active='true']{background:var(--sfr-soft,var(--sf-zone-soft));}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item:focus-visible{outline:2px solid var(--sf-focus-ring,var(--sf-accent));outline-offset:-2px;}",
  ".sf-native-fwd-ava{width:32px;height:32px;border-radius:50%;flex:none;display:inline-flex;align-items:center;justify-content:center;background:var(--sf-bg);border:1px solid var(--sf-hairline,var(--sf-border));color:var(--sf-accent);}",
  ".sf-native-fwd-dropdown button.sf-native-fwd-item[aria-selected='true'] .sf-native-fwd-ava{background:var(--sf-btn-primary-bg);border-color:transparent;color:var(--sf-btn-primary-fg);}",
  ".sf-native-fwd-item-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px;}",
  ".sf-native-fwd-item-title{font-size:15px;line-height:21px;font-weight:500;color:var(--sf-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".sf-native-fwd-item[aria-selected='true'] .sf-native-fwd-item-title{color:var(--sf-accent);font-weight:600;}",
  ".sf-native-fwd-item-meta{font-size:15px;line-height:20px;color:var(--sf-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".sf-native-fwd-check{flex:none;display:inline-flex;align-items:center;color:var(--sf-btn-primary-bg);}",
  ".sf-native-fwd-empty{font-size:15px;line-height:24px;color:var(--sf-ink-3);text-align:center;padding:14px 8px;}",
  ".sf-native-fwd-foot-hint{font-size:15px;color:var(--sf-ink-3);line-height:1.35;}",
].join("");

export interface SessionForwardDialogProps {
  readonly open: boolean;
  readonly selectedText: string;
  readonly sourceLabel: string;
  readonly currentHostSessionId?: string | null;
  readonly apiBase?: string;
  readonly hostDraftWriter?: HostDraftWriter | null;
  readonly fetchImpl?: typeof fetch;
  /** Optional honest inline hint (e.g. file path auto-resolve fallback notice); >=15px. */
  readonly noticeHint?: string | null;
  /** True while a lazy payload resolution (e.g. file path) is still in flight; blocks premature draft/direct-send actions. */
  readonly resolving?: boolean;
  readonly onClose: () => void;
  readonly onDone?: () => void;
}

const FWD_DROPDOWN_GAP = 6;
const FWD_DROPDOWN_MARGIN = 8;
const FWD_DROPDOWN_MAX_HEIGHT = 336;

/** Measure real DOM geometry (trigger/header/footer) and delegate to the pure model calculation. */
function measureDropdownPosition(
  trigger: HTMLElement | null,
  dialogPanel: HTMLElement | null,
  itemCount: number,
  groupCount: number,
): ForwardDropdownPosition {
  const win = typeof window !== "undefined" ? window : null;
  const vw = win && win.innerWidth > 0 ? win.innerWidth : 1024;
  const vh = win && win.innerHeight > 0 ? win.innerHeight : 800;

  let triggerRect: ForwardDropdownRect | null = null;
  try {
    const rect = trigger && typeof trigger.getBoundingClientRect === "function" ? trigger.getBoundingClientRect() : null;
    if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.top) && Number.isFinite(rect.right) && Number.isFinite(rect.bottom)) {
      triggerRect = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    }
  } catch {
    /* trigger measurement is best-effort */
  }

  let headerBottom = FWD_DROPDOWN_MARGIN;
  try {
    const head = dialogPanel?.querySelector<HTMLElement>(".sf-dialog-head");
    if (head && typeof head.getBoundingClientRect === "function") {
      const hr = head.getBoundingClientRect();
      if (Number.isFinite(hr.bottom) && hr.bottom > 0) headerBottom = Math.max(headerBottom, hr.bottom);
    }
  } catch {
    /* header measurement is best-effort */
  }

  // Visible footer action bar: prefer the footer container, fall back to the visible send button rect.
  let footer: Pick<ForwardDropdownRect, "top" | "bottom"> | null = null;
  try {
    const candidates = [
      dialogPanel?.querySelector<HTMLElement>(".sf-dialog-foot") ?? null,
      dialogPanel?.querySelector<HTMLElement>('[data-testid="session-forward-send"]') ?? null,
    ];
    for (const el of candidates) {
      if (!el || typeof el.getBoundingClientRect !== "function") continue;
      const fr = el.getBoundingClientRect();
      if (Number.isFinite(fr.top) && Number.isFinite(fr.bottom) && fr.bottom > fr.top && fr.width > 0) {
        footer = { top: fr.top, bottom: fr.bottom };
        break;
      }
    }
  } catch {
    /* footer measurement is best-effort */
  }

  return computeForwardDropdownGeometry({
    viewportWidth: vw,
    viewportHeight: vh,
    trigger: triggerRect,
    headerBottom,
    footer,
    itemCount,
    groupCount,
    margin: FWD_DROPDOWN_MARGIN,
    gap: FWD_DROPDOWN_GAP,
    maxHeight: FWD_DROPDOWN_MAX_HEIGHT,
  });
}

function sameDropdownPosition(a: ForwardDropdownPosition, b: ForwardDropdownPosition): boolean {
  return (
    a.left === b.left
    && a.top === b.top
    && a.bottom === b.bottom
    && a.width === b.width
    && a.maxHeight === b.maxHeight
    && a.placement === b.placement
  );
}

function nextForwardRequestId(): string {
  try {
    const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
      const id = cryptoObj.randomUUID();
      if (typeof id === "string" && id.length > 0) return `fwd_${id}`;
    }
  } catch {
    /* fall through to a time+random id */
  }
  return `fwd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 直传尝试的 requestId 只按「目标 uid + 代次 + 逐字内容」保存。传输结果不明（断线/回执不明/
 * uncertain）时保留同一个 requestId，用户再次操作或重开弹窗仍复用该 id，让服务端按回执去重，
 * 不会因为换一个新 id 而触发第二次投递。得到确定结果（completed/accepted/failed/拒绝）才清除。
 */
const pendingDirectRequestIds = new Map<string, string>();

function directAttemptKey(input: {
  readonly sessionUid: string;
  readonly generation: number;
  readonly text: string;
}): string {
  return `${input.sessionUid}\u0000${input.generation}\u0000${input.text}`;
}

function nextDirectRequestId(key: string): string {
  const existing = pendingDirectRequestIds.get(key);
  if (existing) return existing;
  const created = nextForwardRequestId();
  pendingDirectRequestIds.set(key, created);
  return created;
}

/** Honest direct-pass-through terminal wording: never claims the other side has read or processed. */
function directSuccessMessage(status: "completed" | "accepted"): string {
  return status === "completed"
    ? "已发送到目标（目标已确认处理完成）"
    : "目标已接收本次发送，尚未确认处理完成";
}

const DIRECT_UNCERTAIN_MESSAGE =
  "发送结果无法确认（连接中断或回执不明）。为避免重复发送，未自动重试；请先到目标确认，再决定是否继续。";

/** True when any error/receipt shape carries the canonical quota code or explicit quota wording. */
function quotaFailureIn(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as { error?: unknown; code?: unknown; message?: unknown; data?: unknown };
  if (isQuotaExceededReason(record.code) || isQuotaLimitText(record.message)) return true;
  if (typeof record.error === "string" && isQuotaExceededReason(record.error)) return true;
  if (record.error && typeof record.error === "object") {
    const nested = record.error as { code?: unknown; message?: unknown };
    if (isQuotaExceededReason(nested.code) || isQuotaLimitText(nested.message)) return true;
  }
  if (record.data && typeof record.data === "object") {
    const nested = record.data as { code?: unknown; error?: unknown; message?: unknown };
    if (
      isQuotaExceededReason(nested.code)
      || (typeof nested.error === "string" && isQuotaExceededReason(nested.error))
      || isQuotaLimitText(nested.message)
    ) {
      return true;
    }
  }
  return false;
}

/** Extract the host's concrete error message from an error envelope or receipt payload. */
function forwardDeliveryErrorMessage(payload: unknown, fallback: string): string {
  if (quotaFailureIn(payload)) return quotaExceededMessage("forward");
  const messageOf = (value: unknown): string | null => {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (value && typeof value === "object") {
      const msg = (value as { message?: unknown }).message;
      if (typeof msg === "string" && msg.trim()) return msg.trim();
    }
    return null;
  };
  if (payload && typeof payload === "object") {
    const record = payload as { error?: unknown; message?: unknown; data?: unknown };
    const fromError = messageOf(record.error);
    if (fromError) return fromError;
    const fromMessage = messageOf(record.message);
    if (fromMessage) return fromMessage;
    if (record.data && typeof record.data === "object") {
      const data = record.data as { error?: unknown; message?: unknown };
      const fromDataError = messageOf(data.error);
      if (fromDataError && /[\u4e00-\u9fff]/.test(fromDataError)) return fromDataError;
      const fromDataMessage = messageOf(data.message);
      if (fromDataMessage) return fromDataMessage;
    }
  }
  return fallback;
}

function failedReceiptMessage(data: unknown): string {
  if (quotaFailureIn(data)) return quotaExceededMessage("forward");
  if (data && typeof data === "object") {
    const record = data as { message?: unknown; error?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.error === "string" && record.error.trim() && /[\u4e00-\u9fff]/.test(record.error)) {
      return record.error.trim();
    }
  }
  return "转发未完成，请稍后重试";
}

/** Honest wording: queued = host accepted into its delivery queue; delivered = host confirmed handoff. */
function forwardDeliverySuccessMessage(status: "queued" | "delivered"): string {
  return status === "delivered"
    ? "已发送到目标会话（已交由宿主投递）"
    : "已发送到目标会话（宿主已接收，进入投递队列）";
}

async function fetchSessionRows(base: string, fetcher: typeof fetch): Promise<readonly RawForwardSessionRow[]> {
  const res = await fetcher(`${base}/sessions`, { method: "GET" });
  if (!res || !res.ok) throw new Error("sessions http not ok");
  const body = (await res.json()) as { ok?: unknown; data?: unknown } | null;
  if (!body || body.ok !== true || !Array.isArray(body.data)) throw new Error("sessions envelope not ok");
  return body.data as readonly RawForwardSessionRow[];
}

/**
 * `SessionForwardDialog` itself renders above `<SfDialog>`'s `OverlayOwnerContext.Provider`,
 * so this tiny probe rendered inside the dialog children reads the owning overlay id and hands
 * it up. The teleported dropdown then carries the same `data-sf-overlay-id` as its dialog.
 */
function ForwardOverlayOwnerProbe(props: {
  readonly onOwnerId: (id: string | null) => void;
}): ReactElement | null {
  const ownerId = useContext(OverlayOwnerContext);
  const { onOwnerId } = props;
  useEffect(() => {
    onOwnerId(ownerId);
  }, [ownerId, onOwnerId]);
  return null;
}

export function SessionForwardDialog(props: SessionForwardDialogProps): ReactElement {
  const base = (props.apiBase || "/superfish/api").replace(/\/+$/, "");
  const fetcher = props.fetchImpl ?? fetch;
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [dropdownOpen, setDropdownOpen] = useState(false);
  /** Selection is keyed by the real sessionUid (never the host display/session id). */
  const [selectedSessionUid, setSelectedSessionUid] = useState<string | null>(null);
  const [selectionCleared, setSelectionCleared] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [rows, setRows] = useState<readonly RawForwardSessionRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [liveTick, setLiveTick] = useState(0);
  const [busyKind, setBusyKind] = useState<"draft" | "send" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  /** Direct pass-through accepted by the target but not yet confirmed complete (neutral, not "success"). */
  const [acceptedMsg, setAcceptedMsg] = useState<string | null>(null);
  const [directSent, setDirectSent] = useState(false);
  /** Direct pass-through result was unknown: lock sending so the interaction cannot double-send. */
  const [uncertainLock, setUncertainLock] = useState(false);
  const [uncertainMsg, setUncertainMsg] = useState<string | null>(null);
  const [dropdownPos, setDropdownPos] = useState<ForwardDropdownPosition>(() => measureDropdownPosition(null, null, 0, 0));
  const [ownerOverlayId, setOwnerOverlayId] = useState<string | null>(null);
  const busyRef = useRef(false);
  const openGenRef = useRef(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const comboboxRef = useRef<HTMLDivElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const reactId = useId();
  const idSuffix = reactId.replace(/[^a-zA-Z0-9_-]/g, "");
  const listboxId = `session-forward-list-${idSuffix}`;
  const dropdownId = `session-forward-dropdown-${idSuffix}`;
  const busy = busyKind !== null;

  const overlayStack = useOverlayStack();
  const surfaceScope = useOptionalSurfaceScope();
  const themeStore = useThemeStore();
  const resolvedTheme: "light" | "dark" =
    surfaceScope?.resolvedTheme
    ?? (themeStore.themeMode === "light" || themeStore.themeMode === "dark"
      ? themeStore.themeMode
      : themeStore.hostDark || readHostDarkFromDom()
        ? "dark"
        : "light");
  const activePref = themeStore.previewPref ?? themeStore.pref;
  const dropdownThemeVars = useMemo(() => {
    const palette = resolvePalette(resolvedTheme, resolvedTheme === "dark", activePref);
    return tokensToCssVars(palette, zoneToThemeZone(surfaceScope?.zone ?? "home")) as CSSProperties;
  }, [resolvedTheme, surfaceScope?.zone, activePref]);
  const ownerStackIndex = ownerOverlayId ? overlayStack.findIndex((entry) => entry.id === ownerOverlayId) : -1;
  const dropdownZIndex = ownerStackIndex >= 0
    ? overlayZIndexForStackIndex(ownerStackIndex) + 5
    : 1400 + Math.max(0, overlayStack.length);

  // Reset per-open interaction state only when the dialog opens (retry must not wipe note/query).
  useEffect(() => {
    if (!props.open) {
      setDropdownOpen(false);
      return;
    }
    setQuery("");
    setNote("");
    setDropdownOpen(false);
    setSelectedSessionUid(null);
    setSelectionCleared(false);
    setActiveIndex(0);
    setErrorMsg(null);
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setDirectSent(false);
    setUncertainLock(false);
    setUncertainMsg(null);
    setBusyKind(null);
    busyRef.current = false;
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    const gen = ++openGenRef.current;
    let alive = true;
    setLoading(true);
    setLoadError(null);
    setRows([]);
    fetchSessionRows(base, fetcher)
      .then((list) => {
        if (!alive || openGenRef.current !== gen) return;
        setRows(list);
        setLoadError(null);
      })
      .catch(() => {
        if (!alive || openGenRef.current !== gen) return;
        setLoadError("会话列表读取失败，请重试");
      })
      .finally(() => {
        if (alive && openGenRef.current === gen) setLoading(false);
      });
    return () => { alive = false; };
    // fetcher identity stable for session open; reloadTick drives manual retry
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open, base, reloadTick]);

  // Always read the host live snapshot when rows arrive/retry or the dropdown reopens; no provider
  // -> pure field filter still applies.
  const liveHost = useMemo(() => getForwardLiveHostSnapshot(), [rows, reloadTick, liveTick]);

  // The dialog may stay open for a long time: re-read the host's archived/listed snapshot each
  // time the target dropdown expands so sessions archived in the meantime are filtered out.
  useEffect(() => {
    if (dropdownOpen) setLiveTick((n) => n + 1);
  }, [dropdownOpen]);

  const filtered = useMemo(
    () => filterForwardSessionTargets(rows, { currentHostSessionId: props.currentHostSessionId, query, limit: 60, liveHost }),
    [rows, props.currentHostSessionId, query, liveHost],
  );

  const indexByUid = useMemo(() => {
    const map = new Map<string, number>();
    filtered.items.forEach((item, index) => map.set(item.sessionUid, index));
    return map;
  }, [filtered.items]);

  const selectedItem = useMemo<ForwardSessionTarget | null>(() => {
    if (selectionCleared || selectedSessionUid === null) return null;
    return filtered.items.find((it) => it.sessionUid === selectedSessionUid) ?? null;
  }, [filtered.items, selectedSessionUid, selectionCleared]);

  const activeItem = filtered.items[activeIndex] ?? null;
  const selectedAgentLink = selectedItem?.agentLink ?? null;
  const directMode = selectedAgentLink?.mode === "direct";

  const draftText = useMemo(
    () => buildSessionForwardDraftText({ text: props.selectedText, sourceLabel: props.sourceLabel, note }),
    [props.selectedText, props.sourceLabel, note],
  );
  const directText = useMemo(
    () => buildSessionForwardDirectText({ text: props.selectedText, note }),
    [props.selectedText, note],
  );

  const sourcePreview = props.selectedText.length > 120 ? `${props.selectedText.slice(0, 120)}…` : props.selectedText;

  // Focus search only when the dropdown opens (not the collapsed trigger), and highlight current selection.
  useEffect(() => {
    if (!dropdownOpen) return;
    const input = searchRef.current;
    if (input) {
      try {
        input.focus();
      } catch {
        /* focus is best-effort */
      }
    }
    const selectedUid = selectedItem?.sessionUid ?? "";
    const idx = selectedUid ? filtered.items.findIndex((it) => it.sessionUid === selectedUid) : -1;
    setActiveIndex(idx >= 0 ? idx : 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropdownOpen]);

  // Keep keyboard highlight within bounds when the filtered set shrinks while open.
  useEffect(() => {
    setActiveIndex((idx) => {
      if (filtered.items.length === 0) return 0;
      return Math.min(Math.max(0, idx), filtered.items.length - 1);
    });
  }, [filtered.items.length]);

  // Position the teleported dropdown from the trigger rect; follow resize/scroll without moving the dialog.
  const filteredItemCount = filtered.items.length;
  const filteredGroupCount = filtered.groups.length;
  useLayoutEffect(() => {
    if (!dropdownOpen || typeof window === "undefined") return;
    const update = (): void => {
      const trigger = triggerRef.current;
      const panel = trigger && typeof trigger.closest === "function"
        ? (trigger.closest('[role="dialog"]') as HTMLElement | null)
        : null;
      const next = measureDropdownPosition(trigger, panel, filteredItemCount, filteredGroupCount);
      setDropdownPos((prev) => (sameDropdownPosition(prev, next) ? prev : next));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [dropdownOpen, filteredItemCount, filteredGroupCount]);

  // Escape/Tab cooperation with OverlayManager: an open dropdown consumes Escape before the dialog.
  useEffect(() => {
    if (!dropdownOpen) return;
    return registerOverlayPopup({
      id: `session-forward-popup-${idSuffix}`,
      onEscape: () => {
        setDropdownOpen(false);
        try { triggerRef.current?.focus(); } catch { /* best-effort */ }
      },
      onTab: () => setDropdownOpen(false),
      el: dropdownRef.current,
    });
  }, [dropdownOpen, idSuffix]);

  // Click outside the trigger + teleported dropdown closes the dropdown (dialog itself stays open).
  useEffect(() => {
    if (!dropdownOpen || typeof document === "undefined") return;
    const handleOutside = (event: Event): void => {
      const root = comboboxRef.current;
      const menu = dropdownRef.current;
      const target = event.target;
      if (target && typeof (target as Node).nodeType === "number") {
        const node = target as Node;
        if (root && root.contains(node)) return;
        if (menu && menu.contains(node)) return;
      }
      setDropdownOpen(false);
    };
    document.addEventListener("mousedown", handleOutside, true);
    return () => document.removeEventListener("mousedown", handleOutside, true);
  }, [dropdownOpen]);

  // Keep the keyboard-active option visible inside the scrollable list (which lives in the portal).
  useEffect(() => {
    if (!dropdownOpen || !activeItem) return;
    const node = optionRefs.current.get(activeItem.sessionUid);
    if (node && typeof node.scrollIntoView === "function") {
      try {
        node.scrollIntoView({ block: "nearest" });
      } catch {
        /* scrollIntoView is best-effort */
      }
    }
  }, [dropdownOpen, activeItem]);

  // Invalidate a prior direct-send "already sent" lock when the forwarded content changes.
  useEffect(() => {
    setDirectSent(false);
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setUncertainLock(false);
    setUncertainMsg(null);
  }, [props.selectedText]);

  const chooseItem = (item: ForwardSessionTarget): void => {
    setSelectedSessionUid(item.sessionUid);
    setSelectionCleared(false);
    setDirectSent(false);
    // 直传结果不明的锁定与提示属于本次转发内容，不随目标切换而解除；否则切走再切回会假装已解锁。
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setErrorMsg(null);
    setDropdownOpen(false);
    try { triggerRef.current?.focus(); } catch { /* best-effort */ }
  };

  const clearSelection = (): void => {
    setSelectedSessionUid(null);
    setSelectionCleared(true);
    setDirectSent(false);
    // 清空选择只是收起目标，不清除不确定锁定；清空后再选回原目标同样不可绕过。
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setErrorMsg(null);
    setDropdownOpen(false);
    try { triggerRef.current?.focus(); } catch { /* best-effort */ }
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!dropdownOpen) setDropdownOpen(true);
      return;
    }
    if (event.key === "Escape" && dropdownOpen) {
      event.preventDefault();
      event.stopPropagation();
      setDropdownOpen(false);
    }
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Escape") {
      if (dropdownOpen) {
        event.preventDefault();
        event.stopPropagation();
        setDropdownOpen(false);
        try { triggerRef.current?.focus(); } catch { /* best-effort */ }
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const total = filtered.items.length;
      if (total === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((idx) => (idx + delta + total) % total);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const item = activeItem ?? filtered.items[0] ?? null;
      if (item) chooseItem(item);
    }
  };

  const handleDraft = async (): Promise<void> => {
    if (busyRef.current || props.resolving === true || !selectedItem || directSent || uncertainLock) return;
    const target = selectedItem;
    const writer = props.hostDraftWriter !== undefined ? props.hostDraftWriter : getActiveHostDraftWriter();
    if (!writer) {
      setErrorMsg("当前环境暂不支持直接写入会话草稿，请稍后重试或在目标会话中手动操作");
      return;
    }
    busyRef.current = true;
    setBusyKind("draft");
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const outcome = await Promise.resolve(writer(target.sessionId, draftText));
      if (!outcome.ok) {
        setErrorMsg(outcome.message || "未能写入目标会话草稿");
        return;
      }
      try { props.onDone?.(); } catch { /* caller callbacks must not turn a real success into an error */ }
      try { props.onClose(); } catch { /* caller callback error must not be misreported as write failure */ }
    } catch {
      setErrorMsg("写入草稿时出错，未确认成功，请稍后重试或在目标会话中手动操作");
    } finally {
      busyRef.current = false;
      setBusyKind(null);
    }
  };

  const markDirectUncertain = (): void => {
    // Keep the request id in pendingDirectRequestIds so any later explicit attempt reuses it.
    setUncertainMsg(DIRECT_UNCERTAIN_MESSAGE);
    setUncertainLock(true);
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setErrorMsg(null);
  };

  /**
   * Direct pass-through: sends ONLY the verbatim selection plus the user-typed note. It never adds
   * a source label, never trims, and never uses the trimming promptSession path. Transport result
   * unknown (throw, unreadable body, uncertain status) locks sending around the same requestId.
   */
  const handleDirectPassThrough = async (
    target: ForwardSessionTarget,
    link: NonNullable<ForwardSessionTarget["agentLink"]>,
  ): Promise<void> => {
    const passText = buildSessionForwardDirectText({ text: props.selectedText, note });
    const planKey = directAttemptKey({ sessionUid: target.sessionUid, generation: link.generation, text: passText });
    const requestId = nextDirectRequestId(planKey);
    let response: Response;
    try {
      response = await fetcher(`${base}/w24-forward/deliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "to_session",
          targetSessionUid: target.sessionUid,
          text: passText,
          immediateSend: true,
          requestId,
          agentLinkGeneration: link.generation,
          agentLinkMode: "direct",
        }),
      });
    } catch {
      markDirectUncertain();
      return;
    }
    let payload: unknown = null;
    let parsed = true;
    try {
      payload = await response.json();
    } catch {
      parsed = false;
      payload = null;
    }
    const envelope = payload as { ok?: unknown; data?: unknown } | null;
    const hasEnvelope = !!envelope && typeof envelope === "object";
    if (!parsed || !hasEnvelope || !response || response.ok !== true || envelope.ok !== true) {
      if (parsed && hasEnvelope && (response.ok !== true || envelope.ok === false)) {
        // A parsed error envelope is a definite server refusal: nothing was sent, new attempts allowed.
        pendingDirectRequestIds.delete(planKey);
        setErrorMsg(forwardDeliveryErrorMessage(payload, "直传未成功，未发送"));
        return;
      }
      // 200 with an unreadable or unknown body: outcome cannot be verified → uncertain + locked.
      markDirectUncertain();
      return;
    }
    const data = envelope.data as { status?: unknown; message?: unknown; error?: unknown } | null;
    if (!data || typeof data !== "object") {
      markDirectUncertain();
      return;
    }
    const status = data.status;
    if (status === "failed" || status === "rejected") {
      pendingDirectRequestIds.delete(planKey);
      if (quotaFailureIn(data)) {
        setErrorMsg(quotaExceededMessage("forward"));
        return;
      }
      const message = typeof data.message === "string" && data.message.trim()
        ? data.message.trim()
        : status === "rejected"
          ? "目标未接受本次发送，未发送"
          : "直传未完成，未发送";
      setErrorMsg(message);
      return;
    }
    if (status === "uncertain") {
      // Keep the same request id: a later retry is answered from the cached receipt, never re-sent.
      if (quotaFailureIn(data)) {
        setUncertainMsg(quotaExceededMessage("forward"));
        setUncertainLock(true);
        return;
      }
      setUncertainMsg(
        typeof data.message === "string" && data.message.trim()
          ? `${data.message.trim()}。未自动重试；请先到目标确认。`
          : DIRECT_UNCERTAIN_MESSAGE,
      );
      setUncertainLock(true);
      return;
    }
    if (status === "accepted" || status === "completed") {
      pendingDirectRequestIds.delete(planKey);
      if (status === "accepted") {
        setAcceptedMsg(directSuccessMessage(status));
        setSuccessMsg(null);
      } else {
        setSuccessMsg(directSuccessMessage(status));
        setAcceptedMsg(null);
      }
      setDirectSent(true);
      try { props.onDone?.(); } catch { /* caller callbacks must not turn a real receipt into an error */ }
      return;
    }
    // queued/delivered/unknown are not valid direct receipts: cannot claim success → uncertain.
    markDirectUncertain();
  };

  const handleDirectSend = async (): Promise<void> => {
    if (busyRef.current || props.resolving === true || !selectedItem || directSent || uncertainLock) return;
    const target = selectedItem;
    if (!target.sessionUid) {
      setErrorMsg("目标会话标识缺失，请重新选择");
      return;
    }
    const link = target.agentLink;
    busyRef.current = true;
    setBusyKind("send");
    setErrorMsg(null);
    setSuccessMsg(null);
    setAcceptedMsg(null);
    setUncertainMsg(null);
    try {
      if (link && link.mode === "direct") {
        await handleDirectPassThrough(target, link);
        return;
      }
      // Unbound / command / self keep the old payload and old receipt semantics. A bound command/self
      // target attaches its generation + mode so the host can reject a stale binding instead of rerouting.
      let response: Response;
      try {
        response = await fetcher(`${base}/w24-forward/deliver`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: "to_session",
            targetSessionUid: target.sessionUid,
            text: draftText,
            note: note.trim(),
            sourceLabel: props.sourceLabel || "转发",
            immediateSend: true,
            requestId: nextForwardRequestId(),
            ...(link ? { agentLinkGeneration: link.generation, agentLinkMode: link.mode } : {}),
          }),
        });
      } catch {
        setErrorMsg("无法连接服务，转发未成功，请稍后重试");
        return;
      }
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      const envelope = payload as { ok?: unknown; data?: unknown } | null;
      if (!response || response.ok !== true || (envelope && envelope.ok === false)) {
        setErrorMsg(forwardDeliveryErrorMessage(payload, "转发未成功，请稍后重试"));
        return;
      }
      const data = (envelope && envelope.ok === true ? envelope.data : payload) as
        | { status?: unknown }
        | null;
      if (!data || typeof data !== "object") {
        setErrorMsg("转发回执格式异常，请稍后重试");
        return;
      }
      if (data.status === "failed") {
        setErrorMsg(failedReceiptMessage(data));
        return;
      }
      if (data.status !== "queued" && data.status !== "delivered") {
        setErrorMsg("转发回执缺少投递状态，未确认成功");
        return;
      }
      // Only a real host receipt reaches here: queued = host accepted into its delivery queue,
      // delivered = host confirmed handoff. Never claims the other side has read it.
      const message = forwardDeliverySuccessMessage(data.status);
      const writerForOpen = props.hostDraftWriter !== undefined ? props.hostDraftWriter : getActiveHostDraftWriter();
      const opener = getHostSessionOpener(writerForOpen);
      let jumped = false;
      if (opener) {
        try {
          jumped = opener(target.sessionId) === true;
        } catch {
          jumped = false;
        }
      }
      try { props.onDone?.(); } catch { /* caller callbacks must not turn a real success into an error */ }
      if (jumped) {
        try { props.onClose(); } catch { /* caller callback error must not be misreported as delivery failure */ }
        return;
      }
      setSuccessMsg(`${message}。请手动切换到目标会话查看`);
      setDirectSent(true);
    } catch {
      if (link && link.mode === "direct") {
        // Unexpected failure after the direct request may have been sent: unknown outcome, locked.
        setUncertainMsg(DIRECT_UNCERTAIN_MESSAGE);
        setUncertainLock(true);
      } else {
        setErrorMsg("转发未成功，请稍后重试");
      }
    } finally {
      busyRef.current = false;
      setBusyKind(null);
    }
  };

  const labelStyle: CSSProperties = { fontSize: 15, lineHeight: "20px", color: "var(--sf-ink)", fontWeight: 600 };
  const errorFailureView = errorMsg ? forwardFailureView(errorMsg) : null;
  const uncertainFailureView = uncertainMsg ? forwardFailureView(uncertainMsg) : null;
  const footerSendDisabled = busy || props.resolving === true || !selectedItem || directSent || uncertainLock;

  const footer = (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, width: "100%", flexWrap: "wrap" }}>
      <span className="sf-native-fwd-foot-hint" style={{ fontSize: 15, color: "var(--sf-ink-3)", lineHeight: 1.35 }}>默认放进草稿，不自动发送</span>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <SfButton
          variant="secondary"
          size="sm"
          className="sf-btn"
          data-testid="session-forward-send"
          style={{ fontSize: 15, height: 38, borderRadius: 9, padding: "0 14px", background: "var(--sf-surface)", color: "var(--sf-ink)", border: "1px solid var(--sf-border)" }}
          disabled={footerSendDisabled}
          onClick={() => void handleDirectSend()}
        >
          直接发送
        </SfButton>
        <SfButton
          variant="primary"
          size="sm"
          className="sf-btn sf-btn-primary"
          data-testid="session-forward-draft"
          style={{ fontSize: 15, height: 38, borderRadius: 9, padding: "0 14px", background: "var(--sf-btn-primary-bg)", color: "var(--sf-btn-primary-fg)", border: "1px solid transparent" }}
          disabled={footerSendDisabled}
          onClick={() => void handleDraft()}
        >
          发送到对话框
        </SfButton>
      </div>
    </div>
  );

  const triggerLabel = selectedItem
    ? selectedItem.agentLink
      ? `${selectedItem.title} · ${formatAgentLinkModeLabel(selectedItem.agentLink.mode)}`
      : selectedItem.title
    : "请选择目标会话";

  const dropdownPortal = typeof document !== "undefined" && props.open
    ? createPortal(
        <div
          id={dropdownId}
          ref={dropdownRef}
          className="sf-native-fwd-dropdown"
          data-testid="session-forward-dropdown"
          data-sf-portal-root=""
          data-sf-portal-kind="forward-dropdown"
          data-sf-overlay-id={ownerOverlayId ?? undefined}
          data-placement={dropdownPos.placement}
          data-theme={resolvedTheme}
          hidden={!dropdownOpen}
          style={{
            ...dropdownThemeVars,
            position: "fixed",
            left: dropdownPos.left,
            ...(dropdownPos.top !== undefined ? { top: dropdownPos.top } : {}),
            ...(dropdownPos.bottom !== undefined ? { bottom: dropdownPos.bottom } : {}),
            width: dropdownPos.width,
            maxWidth: "calc(100vw - 16px)",
            maxHeight: dropdownPos.maxHeight,
            zIndex: dropdownZIndex,
            background: "var(--sf-surface)",
            color: "var(--sf-ink)",
            colorScheme: resolvedTheme,
            fontSize: 15,
            lineHeight: "22px",
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
        >
          <style>{NATIVE_FORWARD_MODAL_CSS}</style>
          <div className="sf-native-fwd-search-wrap">
            <span className="sf-native-fwd-search-icon" aria-hidden="true">
              <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
                <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
              </svg>
            </span>
            <input
              ref={searchRef}
              type="search"
              role="combobox"
              aria-autocomplete="list"
              className="sf-native-fwd-input"
              data-testid="session-forward-search"
              data-sf-autofocus="true"
              aria-controls={listboxId}
              aria-expanded={dropdownOpen}
              aria-activedescendant={dropdownOpen && activeItem ? `${listboxId}-option-${activeIndex}` : undefined}
              value={query}
              disabled={busy}
              autoComplete="off"
              style={{ fontSize: 15 }}
              placeholder="搜索会话标题、伙伴或项目"
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIndex(0);
                if (!dropdownOpen) setDropdownOpen(true);
              }}
              onKeyDown={handleSearchKeyDown}
            />
          </div>

          {!loading && !loadError ? (
            filtered.items.length === 0 ? (
              <div className="sf-native-fwd-empty" data-testid="session-forward-empty">
                没有匹配的会话
              </div>
            ) : (
              <div role="listbox" aria-label="目标会话" id={listboxId} className="sf-native-fwd-list" data-testid="session-forward-list">
                {filtered.groups.map((group) => (
                  <div
                    key={group.key}
                    role="group"
                    aria-label={group.label}
                    className="sf-native-fwd-group"
                    data-testid={`session-forward-group-${group.key}`}
                    data-group={group.key}
                  >
                    <div className="sf-native-fwd-group-title" data-testid="session-forward-group-title">{group.label}</div>
                    {group.items.map((item) => {
                      const flatIndex = indexByUid.get(item.sessionUid) ?? 0;
                      const active = activeIndex === flatIndex;
                      const selected = selectedItem?.sessionUid === item.sessionUid;
                      return (
                        <button
                          key={item.sessionUid}
                          ref={(node) => {
                            if (node) optionRefs.current.set(item.sessionUid, node);
                            else optionRefs.current.delete(item.sessionUid);
                          }}
                          type="button"
                          role="option"
                          id={`${listboxId}-option-${flatIndex}`}
                          aria-selected={selected}
                          tabIndex={-1}
                          className="sf-native-fwd-item"
                          data-testid="session-forward-item"
                          data-session-id={item.sessionId}
                          data-session-uid={item.sessionUid}
                          data-agent-link-mode={item.agentLink?.mode}
                          data-group={group.key}
                          data-active={active ? "true" : undefined}
                          onMouseEnter={() => setActiveIndex(flatIndex)}
                          onClick={() => chooseItem(item)}
                        >
                          <span className="sf-native-fwd-ava" aria-hidden="true">
                            <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
                              <path d="M21 12a8 8 0 0 1-8 8H4l2-3a8 8 0 1 1 15-5z" />
                            </svg>
                          </span>
                          <div className="sf-native-fwd-item-body">
                            <div className="sf-native-fwd-item-title">{item.title}</div>
                            <div className="sf-native-fwd-item-meta">{formatSessionMetaLabel(item)}</div>
                          </div>
                          {selected ? (
                            <span className="sf-native-fwd-check" aria-hidden="true"><CheckMarkIcon size={18} /></span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            )
          ) : null}
        </div>,
        document.body,
      )
    : null;

  return (
    <SfDialog
      open={props.open}
      title="转到会话"
      description="选择目标会话，可先放入它的输入框草稿，也可直接发送"
      width={540}
      className="sf-native-fwd-modal"
      onClose={() => props.onClose()}
      footer={footer}
      data-testid="session-forward-dialog"
    >
      <div data-testid="session-forward-body" className="sf-native-fwd-body" style={{ display: "flex", flexDirection: "column", gap: 16, fontSize: 15, color: "var(--sf-ink)" }}>
        <style>{NATIVE_FORWARD_MODAL_CSS}</style>

        <div data-testid="session-forward-source-card" className="sf-native-fwd-source-card">
          <div className="sf-native-fwd-source-top">
            <span className="sf-native-fwd-source-tag">来源：{props.sourceLabel}</span>
            <span className="sf-native-fwd-source-meta">共 {props.selectedText.length} 字</span>
          </div>
          <div className="sf-native-fwd-source-quote">
            {sourcePreview}
          </div>
        </div>

        <label className="sf-native-fwd-field">
          <span className="sf-native-fwd-field-label" style={labelStyle}>附言（可选）</span>
          <input
            type="text"
            className="sf-native-fwd-input"
            data-testid="session-forward-note"
            value={note}
            disabled={busy}
            placeholder="给这段内容加一句说明"
            onChange={(e) => {
              setNote(e.target.value);
              setDirectSent(false);
              setSuccessMsg(null);
              setAcceptedMsg(null);
            }}
          />
        </label>

        <div className="sf-native-fwd-field">
          <span className="sf-native-fwd-field-label" style={labelStyle}>目标会话</span>
          <div ref={comboboxRef}>
            <div className="sf-native-fwd-target-row">
              <button
                ref={triggerRef}
                type="button"
                className="sf-native-fwd-trigger"
                data-testid="session-forward-trigger"
                data-session-uid={selectedItem?.sessionUid}
                data-sf-autofocus="true"
                aria-haspopup="listbox"
                aria-expanded={dropdownOpen}
                aria-controls={dropdownId}
                disabled={busy}
                onClick={() => setDropdownOpen((open) => !open)}
                onKeyDown={handleTriggerKeyDown}
              >
                <span className="sf-native-fwd-trigger-text" data-placeholder={selectedItem ? "false" : "true"}>
                  {triggerLabel}
                </span>
                <span className="sf-native-fwd-caret" aria-hidden="true"><ChevronDownIcon size={16} rotated={dropdownOpen} /></span>
              </button>
              {selectedItem ? (
                <button type="button" className="sf-native-fwd-clear" data-testid="session-forward-clear" aria-label="清空已选会话" disabled={busy} onClick={clearSelection}>
                  清空
                </button>
              ) : null}
            </div>

            {loading ? (
              <div data-testid="session-forward-loading" style={{ fontSize: 15, lineHeight: "24px", color: "var(--sf-ink-3)", padding: "8px 0" }}>
                <SfLoading label="正在读取会话…" variant="inline" />
              </div>
            ) : loadError ? (
              <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", flexWrap: "wrap" }}>
                <span style={{ fontSize: 15, color: "var(--sf-danger)" }}>{loadError}</span>
                <SfButton variant="secondary" size="sm" className="sf-btn" data-testid="session-forward-retry" style={{ fontSize: 15 }} onClick={() => setReloadTick((n) => n + 1)}>重试</SfButton>
              </div>
            ) : null}
          </div>
        </div>

        {selectedAgentLink ? (
          <div data-testid="session-forward-agent-link" role="status" className="sf-native-fwd-agent">
            <span style={{ fontSize: 15, color: "var(--sf-ink)" }}>
              实际目标：{formatAgentLinkTargetLabel(selectedAgentLink)}（绑定第 {selectedAgentLink.generation} 代）
            </span>
            {directMode ? (
              <span style={{ fontSize: 15 }}>直传：只发送选区原文和你填写的附言，不添加来源，也不裁剪首尾。</span>
            ) : (
              <span style={{ fontSize: 15, color: "var(--sf-ink-3)" }}>发送到对话框只放入输入框草稿，由你确认后再发出。</span>
            )}
          </div>
        ) : null}

        {props.resolving === true ? (
          <div data-testid="session-forward-resolving" role="status" className="sf-native-fwd-status" style={{ background: "var(--sf-bg)", color: "var(--sf-ink-2)", fontSize: 15 }}>
            <SfLoading label="正在解析文件路径…" variant="inline" />
          </div>
        ) : null}
        {props.noticeHint ? (
          <div data-testid="session-forward-hint" role="status" className="sf-native-fwd-status" style={{ background: "var(--sf-bg)", border: "1px solid var(--sf-hairline)", color: "var(--sf-ink-2)", fontSize: 15, lineHeight: "22px" }}>
            {props.noticeHint}
          </div>
        ) : null}

        {successMsg ? (
          <div
            role="status"
            data-testid="session-forward-success"
            className="sf-native-fwd-status"
            style={{ fontSize: 15, lineHeight: "22px", background: "var(--sf-ok-soft)", color: "var(--sf-ok)", border: "1px solid var(--sf-ok-border, var(--sf-ok))" }}
          >
            {successMsg}
          </div>
        ) : null}

        {acceptedMsg ? (
          <div
            role="status"
            data-testid="session-forward-accepted"
            className="sf-native-fwd-status"
            style={{ fontSize: 15, lineHeight: "22px", background: "var(--sf-bg)", color: "var(--sf-ink)", border: "1px solid var(--sf-border)" }}
          >
            {acceptedMsg}
          </div>
        ) : null}

        {uncertainMsg ? (
          <div
            role="status"
            data-testid="session-forward-uncertain"
            data-tone={uncertainFailureView?.tone}
            className="sf-native-fwd-status"
            style={{ fontSize: 15, lineHeight: "22px", background: "var(--sf-warn-soft)", color: "var(--sf-warn)", border: "1px solid var(--sf-warn-border, var(--sf-warn))" }}
          >
            {uncertainFailureView ? (
              <span
                data-testid="session-forward-uncertain-quota-label"
                data-tone={uncertainFailureView.tone}
                style={{ fontSize: 15, fontWeight: 600, marginRight: 6, color: "var(--sf-warn)" }}
              >
                {uncertainFailureView.label}
              </span>
            ) : null}
            {uncertainMsg}
          </div>
        ) : null}

        {errorMsg ? (
          <div
            role="alert"
            data-testid="session-forward-error"
            data-tone={errorFailureView?.tone}
            className="sf-native-fwd-status"
            style={{ fontSize: 15, lineHeight: "22px", background: "var(--sf-danger-soft)", color: "var(--sf-danger)", border: "1px solid var(--sf-danger-border, var(--sf-danger))" }}
          >
            {errorFailureView ? (
              <span
                data-testid="session-forward-quota-label"
                data-tone={errorFailureView.tone}
                style={{ fontSize: 15, fontWeight: 600, marginRight: 6, color: "var(--sf-danger)" }}
              >
                {errorFailureView.label}
              </span>
            ) : null}
            {errorMsg}
          </div>
        ) : null}
      </div>
      <ForwardOverlayOwnerProbe onOwnerId={setOwnerOverlayId} />
      {dropdownPortal}
    </SfDialog>
  );
}
