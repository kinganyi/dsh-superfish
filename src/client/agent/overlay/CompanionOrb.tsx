/**
 * `<CompanionOrb>` — 48px blue-token gold-whale companion ball + 360x480 bubble chat +
 * 「随身聊天记录」 SfDialog drawer + `<SelfSideTabView>` for the right-sidebar 「她」 tab.
 * 全部颜色来自 --sf-* 活令牌；外层浮层 pointer-events: none，仅球体与气泡本体开启点击。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { apiGet, apiPost } from "../api.ts";
import { SuperfishBrandMark } from "../../components/Icons.tsx";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { tokensToCssVars } from "../../theme.ts";
import { useResolvedPalette } from "../../theme-store.ts";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { getActiveHostDraftWriter, getHostSessionOpener } from "../../forward/hostDraftWriter.ts";
import { ORB_OVERLAY_CSS, SELF_SIDE_TAB_CSS } from "./orbStyles.ts";
import { setOrbVisible, useOrbVisible } from "./orbVisibility.ts";
import {
  DEFAULT_COMPANION_SETTINGS,
  type CompanionSettingsState,
  type PortableMessageItem,
  type PortableSourceRef,
} from "../types.ts";

export interface CompanionOrbProps {
  readonly apiBase?: string;
  /** `fixed` pins to viewport bottom-right; `relative` stays inside a preview container. */
  readonly containerMode?: "fixed" | "relative";
  readonly initialSettings?: Partial<CompanionSettingsState>;
  readonly initialUnreadCount?: number;
  readonly initialDrawerOpen?: boolean;
  readonly onOpenSource?: (source: PortableSourceRef) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onMergedToMain?: (notice: string) => void;
}

export type CompanionSourceNavigation =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "project"; readonly key: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "home" };

/**
 * 拖拽偏移视口边界收敛：球初始位于 right:24 / bottom:132（48px），
 * 保证球体四边始终留在视口内至少 8px 余量，防止拖出屏幕丢球。
 */
export function clampOrbDragOffset(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number } {
  const vw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1024;
  const vh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 768;
  const minX = Math.min(-(vw - 80), 16);
  const maxX = 16;
  const minY = Math.min(-(vh - 188), 124);
  const maxY = 124;
  const safeX = Number.isFinite(x) ? x : 0;
  const safeY = Number.isFinite(y) ? y : 0;
  return {
    x: Math.max(minX, Math.min(maxX, safeX)),
    y: Math.max(minY, Math.min(maxY, safeY)),
  };
}

export interface BubbleSafePlacement {
  readonly left: number;
  readonly top: number;
  readonly placement: "above" | "below";
}

/**
 * Compute viewport-space bubble placement from the ball rectangle: prefer above the ball,
 * flip below when there is not enough room above, then clamp into the viewport with margin.
 */
export function computeBubbleSafePlacement(
  ballRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  bubbleSize: { readonly width: number; readonly height: number } = { width: 360, height: 480 },
  margin = 8,
): BubbleSafePlacement {
  const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1024;
  const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 768;
  const bw = Number.isFinite(bubbleSize.width) && bubbleSize.width > 0 ? bubbleSize.width : 360;
  const bh = Number.isFinite(bubbleSize.height) && bubbleSize.height > 0 ? bubbleSize.height : 480;
  const m = Number.isFinite(margin) && margin >= 0 ? margin : 8;
  const gapPx = 12;
  const ballLeft = Number.isFinite(ballRect.left) ? ballRect.left : vw - 72;
  const ballTop = Number.isFinite(ballRect.top) ? ballRect.top : vh - 180;
  const ballW = Number.isFinite(ballRect.width) && ballRect.width > 0 ? ballRect.width : 48;
  const ballH = Number.isFinite(ballRect.height) && ballRect.height > 0 ? ballRect.height : 48;

  const maxLeft = Math.max(m, vw - bw - m);
  const left = Math.max(m, Math.min(maxLeft, ballLeft + ballW - bw));

  let placement: "above" | "below" = "above";
  let top = ballTop - gapPx - bh;
  if (top < m) {
    placement = "below";
    top = ballTop + ballH + gapPx;
  }
  const maxTop = Math.max(m, vh - bh - m);
  top = Math.max(m, Math.min(maxTop, top));

  const round2 = (n: number): number => Math.round(n * 100) / 100;
  return { left: round2(left), top: round2(top), placement };
}

/** Resolve a source reference into a concrete navigation action (never leaves a dead click). */
export function resolveCompanionSourceTarget(src: PortableSourceRef): CompanionSourceNavigation {
  const directSession = typeof src.sessionId === "string" ? src.sessionId.trim() : "";
  if (directSession) return { kind: "session", sessionId: directSession };
  const url = (src.jumpUrl || src.url || "").trim();
  if (url && url !== "#" && url !== "#source") {
    const schemeMatch = url.match(/^superfish:\/\/session\/([^?#\s]+)/i);
    if (schemeMatch?.[1]) {
      try { return { kind: "session", sessionId: decodeURIComponent(schemeMatch[1]) }; }
      catch { return { kind: "session", sessionId: schemeMatch[1] }; }
    }
    try {
      const parsed = new URL(url, "http://sf-local.invalid");
      const querySession = parsed.searchParams.get("sessionId") || parsed.searchParams.get("session");
      if (querySession && querySession.trim()) return { kind: "session", sessionId: querySession.trim() };
      const sessionPath = parsed.pathname.match(/\/sessions?\/([^/?#]+)/);
      if (sessionPath?.[1]) {
        try { return { kind: "session", sessionId: decodeURIComponent(sessionPath[1]) }; }
        catch { return { kind: "session", sessionId: sessionPath[1] }; }
      }
      const projectPath = parsed.pathname.match(/\/projects?\/([^/?#]+)/);
      if (projectPath?.[1] && url.startsWith("/")) {
        let key = projectPath[1];
        try { key = decodeURIComponent(projectPath[1]); } catch { /* keep raw segment */ }
        return { kind: "project", key };
      }
    } catch { /* fall through to generic URL handling */ }
    if (!url.startsWith("#") && !url.toLowerCase().startsWith("javascript:")) {
      return { kind: "url", url };
    }
  }
  return { kind: "home" };
}

function useCompanionSourceOpener(props: {
  readonly onOpenSource?: (source: PortableSourceRef) => void;
  readonly onOpenSession?: (sessionId: string) => void;
}): (e: ReactMouseEvent<HTMLAnchorElement>, msg: PortableMessageItem) => void {
  const navigator = useSuperfishNavigator();
  return useCallback((e: ReactMouseEvent<HTMLAnchorElement>, msg: PortableMessageItem): void => {
    e.preventDefault();
    e.stopPropagation();
    const src: PortableSourceRef = msg.source ?? (typeof msg.sourceLink === "string" ? { jumpUrl: msg.sourceLink } : {});
    if (props.onOpenSource) {
      props.onOpenSource(src);
      return;
    }
    const target = resolveCompanionSourceTarget(src);
    if (target.kind === "session") {
      let openedByHost = false;
      const opener = getHostSessionOpener(getActiveHostDraftWriter());
      if (opener) {
        try { openedByHost = opener(target.sessionId) === true; } catch { openedByHost = false; }
      }
      if (!openedByHost && props.onOpenSession) {
        props.onOpenSession(target.sessionId);
      }
      navigator.navigate({ type: "session", sessionId: target.sessionId });
      return;
    }
    if (target.kind === "project") {
      navigator.navigate({ type: "project", key: target.key });
      return;
    }
    if (target.kind === "url") {
      try { window.open(target.url, "_blank", "noopener,noreferrer"); } catch { /* best-effort external open */ }
      return;
    }
    navigator.navigate({ type: "home", focus: "chat" });
  }, [navigator, props.onOpenSource, props.onOpenSession]);
}

function ClockIcon(): ReactElement {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />
    </svg>
  );
}

function HideEyeIcon(): ReactElement {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9.5 5.3A10.5 10.5 0 0 1 12 5c6.5 0 10 7 10 7a18 18 0 0 1-3.1 4.2M6.5 6.7C3.6 8.6 2 12 2 12s3.5 7 10 7c1.8 0 3.4-.4 4.8-1.1" />
      <path d="M3 3l18 18" />
    </svg>
  );
}

function DownChevronIcon(): ReactElement {
  return (
    <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function MessageSourceLink({ msg, onSourceClick }: {
  msg: PortableMessageItem;
  onSourceClick: (e: ReactMouseEvent<HTMLAnchorElement>, msg: PortableMessageItem) => void;
}): ReactElement | null {
  const src = msg.source ?? (typeof msg.sourceLink === "string" ? { jumpUrl: msg.sourceLink } : null);
  if (!src && !msg.sourceLink) return null;
  const label = src?.sourceLabel ?? src?.label ?? "";
  const href = src?.jumpUrl || "#";
  return (
    <div className="sf-orb-source-wrap">
      <a href={href} className="sf-orb-source-link" data-testid="companion-source-link" onClick={(e) => onSourceClick(e, msg)}>
        查看来源
      </a>
      {label ? (
        <>
          <span className="sf-orb-source-sep" aria-hidden="true">·</span>
          <span className="sf-orb-source-label">{label}</span>
        </>
      ) : null}
    </div>
  );
}

function OrbMessageRow({ msg, onSourceClick }: {
  msg: PortableMessageItem;
  onSourceClick: (e: ReactMouseEvent<HTMLAnchorElement>, msg: PortableMessageItem) => void;
}): ReactElement {
  const isUser = msg.role === "user";
  return (
    <div className={`sf-orb-row ${isUser ? "sf-orb-row--user" : "sf-orb-row--assistant"}`}>
      {!isUser ? (
        <span className="sf-orb-mini-ava" aria-hidden="true"><SuperfishBrandMark size={18} /></span>
      ) : null}
      <div className="sf-orb-msg-stack">
        <div
          className={`sf-orb-msg ${isUser ? "sf-orb-msg--user" : "sf-orb-msg--assistant"}`}
          data-testid={`companion-msg-${msg.id}`}
          data-role={msg.role}
        >
          {msg.text}
        </div>
        {!isUser ? <MessageSourceLink msg={msg} onSourceClick={onSourceClick} /> : null}
      </div>
    </div>
  );
}

function scrollMessagesToBottom(el: HTMLDivElement | null): void {
  if (!el) return;
  try { el.scrollTop = el.scrollHeight; } catch { /* headless / jsdom safe */ }
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizeSource(raw: unknown): PortableSourceRef | null {
  if (typeof raw === "string" && raw.trim()) return { jumpUrl: raw.trim() };
  const r = asRecord(raw);
  if (!r) return null;
  const sourceLabel = typeof r["sourceLabel"] === "string" ? r["sourceLabel"]
    : typeof r["label"] === "string" ? r["label"] : undefined;
  const jumpUrl = typeof r["jumpUrl"] === "string" ? r["jumpUrl"]
    : typeof r["url"] === "string" ? r["url"] : undefined;
  const sessionId = typeof r["sessionId"] === "string" ? r["sessionId"] : undefined;
  if (!sourceLabel && !jumpUrl && !sessionId) return null;
  return { sourceLabel, jumpUrl, sessionId };
}

let localSeq = 0;
function nextLocalId(prefix: string): string {
  localSeq += 1;
  return `${prefix}-${String(localSeq)}`;
}

function normalizeMessage(raw: unknown, index: number): PortableMessageItem | null {
  const r = asRecord(raw);
  if (!r) {
    if (typeof raw === "string" && raw.trim()) {
      return { id: `srv-${String(index)}`, role: "assistant", text: raw };
    }
    return null;
  }
  const textRaw = r["text"] ?? r["content"] ?? r["message"] ?? r["body"];
  const question = typeof r["question"] === "string" ? r["question"] : "";
  const answer = typeof r["answer"] === "string" ? r["answer"] : "";
  let text = typeof textRaw === "string" ? textRaw : "";
  if (!text && (question || answer)) text = [question, answer].filter(Boolean).join("\n");
  if (!text.trim()) return null;
  const roleRaw = typeof r["role"] === "string" ? r["role"] : question ? "user" : "assistant";
  const role = roleRaw === "owner" || roleRaw === "human" ? "user" : roleRaw;
  const id = typeof r["id"] === "string" && r["id"]
    ? r["id"]
    : typeof r["messageId"] === "string" && r["messageId"]
      ? r["messageId"]
      : `srv-${String(index)}-${text.slice(0, 8)}`;
  const src = normalizeSource(r["source"]) ?? normalizeSource(r["sourceLink"]);
  const out: PortableMessageItem = {
    id,
    role,
    text,
    createdAt: typeof r["createdAt"] === "string" ? r["createdAt"] : undefined,
    source: src,
    sourceLink: src ? src.jumpUrl : undefined,
  };
  return out;
}

function extractMessageList(data: unknown): PortableMessageItem[] | null {
  const r = asRecord(data);
  if (!r) return Array.isArray(data) ? (data.map((x, i) => normalizeMessage(x, i)).filter(Boolean) as PortableMessageItem[]) : null;
  const list = r["messages"] ?? r["items"] ?? r["results"] ?? (Array.isArray(data) ? data : null);
  if (!Array.isArray(list)) return null;
  const out: PortableMessageItem[] = [];
  list.forEach((item, idx) => {
    const m = normalizeMessage(item, idx);
    if (m) out.push(m);
  });
  return out;
}

function mergeById(existing: readonly PortableMessageItem[], incoming: readonly PortableMessageItem[]): PortableMessageItem[] {
  const seenIds = new Set<string>();
  const seenText = new Set<string>();
  const out: PortableMessageItem[] = [];
  for (const m of incoming) {
    if (seenIds.has(m.id)) continue;
    seenIds.add(m.id);
    seenText.add(`${m.role}:${m.text}`);
    out.push(m);
  }
  for (const m of existing) {
    if (!m.id.startsWith("local-")) continue;
    const textKey = `${m.role}:${m.text}`;
    if (seenText.has(textKey)) continue;
    seenText.add(textKey);
    out.push(m);
  }
  return out;
}

export function CompanionOrb(props: CompanionOrbProps): ReactElement | null {
  const apiBase = props.apiBase;
  const containerMode = props.containerMode ?? "fixed";
  const fixed = containerMode === "fixed";
  const orbVisible = useOrbVisible(true);

  const [open, setOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(props.initialDrawerOpen ?? false);
  const [messages, setMessages] = useState<PortableMessageItem[]>([]);
  const [historyItems, setHistoryItems] = useState<PortableMessageItem[]>([]);
  const [draft, setDraft] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [sending, setSending] = useState(false);
  const [unreadCount, setUnreadCount] = useState(props.initialUnreadCount ?? 0);
  const [settings, setSettings] = useState<CompanionSettingsState>({
    keepMainChatClean: props.initialSettings?.keepMainChatClean ?? DEFAULT_COMPANION_SETTINGS.keepMainChatClean,
    recordToMemory: props.initialSettings?.recordToMemory ?? DEFAULT_COMPANION_SETTINGS.recordToMemory,
  });
  const { notice: mergeNotice, setNotice: setMergeNotice, error: mergeError, setError: setMergeError } = useFeedback();
  const mountedRef = useRef(true);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const [orbHovered, setOrbHovered] = useState(false);
  const [previewHidden, setPreviewHidden] = useState(false);
  const [viewportSize, setViewportSize] = useState(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1024,
    height: typeof window !== "undefined" ? window.innerHeight : 768,
  }));
  const messagesRef = useRef<HTMLDivElement | null>(null);
  const orbPalette = useResolvedPalette("warroom");
  const orbVars = useMemo(() => tokensToCssVars(orbPalette, "warroom") as CSSProperties, [orbPalette]);
  const handleSourceClick = useCompanionSourceOpener(props);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (fixed && !orbVisible) setOpen(false);
  }, [fixed, orbVisible]);

  useEffect(() => {
    if (typeof props.initialUnreadCount === "number") setUnreadCount(props.initialUnreadCount);
  }, [props.initialUnreadCount]);

  useEffect(() => {
    if (!open) return;
    scrollMessagesToBottom(messagesRef.current);
  }, [open, messages]);

  useEffect(() => {
    if (!fixed || typeof window === "undefined") return;
    const onResize = (): void => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight });
      setDragOffset(prev => {
        const next = clampOrbDragOffset(prev.x, prev.y, window.innerWidth, window.innerHeight);
        return next.x === prev.x && next.y === prev.y ? prev : next;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fixed]);

  const applyBubbleSnapshot = useCallback((data: unknown): void => {
    const r = asRecord(data);
    const list = extractMessageList(data);
    if (list !== null) {
      setMessages((prev) => mergeById(prev, list));
    }
    if (r) {
      const sRaw = asRecord(r["settings"]) ?? r;
      setSettings((prev) => ({
        keepMainChatClean: typeof sRaw["keepMainChatClean"] === "boolean" ? sRaw["keepMainChatClean"] : prev.keepMainChatClean,
        recordToMemory: typeof sRaw["recordToMemory"] === "boolean" ? sRaw["recordToMemory"] : prev.recordToMemory,
      }));
      const unread = typeof r["unreadCount"] === "number" ? r["unreadCount"]
        : typeof r["pendingCount"] === "number" ? r["pendingCount"] : undefined;
      if (typeof unread === "number") setUnreadCount(unread);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await apiGet<unknown>(apiBase, "/home/companion-bubble");
        if (cancelled) return;
        applyBubbleSnapshot(data);
      } catch {
        // 离线或纯预览环境无后端：本地会话状态仍可用。
      }
    })();
    return () => { cancelled = true; };
  }, [apiBase, open, applyBubbleSnapshot]);

  useEffect(() => {
    if (!drawerOpen) return;
    let cancelled = false;
    void (async () => {
      try {
        const q = encodeURIComponent(searchQuery.trim());
        const data = await apiGet<unknown>(apiBase, `/home/portable-history?q=${q}`);
        if (cancelled) return;
        const list = extractMessageList(data) ?? [];
        const query = searchQuery.trim().toLowerCase();
        const filtered = query
          ? list.filter((m) => m.text.toLowerCase().includes(query) || (m.source?.sourceLabel ?? "").toLowerCase().includes(query))
          : list;
        const finalList = query && filtered.length === 0 && list.length > 0 ? list : filtered;
        setHistoryItems(finalList.length > 0 || query.length > 0 ? finalList : list);
      } catch {
        if (cancelled) return;
        const query = searchQuery.trim().toLowerCase();
        setHistoryItems(query ? messages.filter((m) => m.text.toLowerCase().includes(query)) : messages);
      }
    })();
    return () => { cancelled = true; };
  }, [drawerOpen, searchQuery, apiBase, messages]);

  const sendBubble = async (explicit?: string): Promise<void> => {
    const content = (explicit ?? draft).trim();
    if (!content || sending) return;
    setSending(true);
    setDraft("");
    const localUser: PortableMessageItem = { id: nextLocalId("local-u"), role: "user", text: content };
    setMessages((prev) => [...prev, localUser]);
    try {
      const res = await apiPost<Record<string, unknown>>(apiBase, "/home/companion-bubble/send", {
        message: content,
        text: content,
        keepMainChatClean: settings.keepMainChatClean,
        recordToMemory: settings.recordToMemory,
      });
      const r = asRecord(res);
      const additions: PortableMessageItem[] = [];
      const serverList = extractMessageList(res);
      if (serverList !== null && serverList.length > 0) {
        for (const m of serverList) {
          if (m.role !== "user") additions.push({ ...m, id: m.id.startsWith("srv-") ? nextLocalId("comp-a") : m.id });
        }
      } else if (r) {
        const nested = asRecord(r["message"]) ?? asRecord(r["assistantMessage"]);
        const replyObj = asRecord(r["reply"]);
        const textCandidate =
          (typeof r["answer"] === "string" ? r["answer"] : undefined)
          ?? (typeof r["reply"] === "string" ? r["reply"] : undefined)
          ?? (replyObj && typeof replyObj["text"] === "string" ? replyObj["text"] : undefined)
          ?? (typeof r["replyText"] === "string" ? r["replyText"] : undefined)
          ?? (nested ? (nested["text"] ?? nested["content"]) : undefined)
          ?? (typeof r["message"] === "string" ? r["message"] : undefined)
          ?? (typeof r["text"] === "string" ? r["text"] : undefined)
          ?? (typeof r["content"] === "string" ? r["content"] : undefined);
        if (typeof textCandidate === "string" && textCandidate.trim()) {
          const topSrc = (typeof r["sourceLabel"] === "string" || typeof r["jumpUrl"] === "string")
            ? { sourceLabel: r["sourceLabel"], jumpUrl: r["jumpUrl"] }
            : undefined;
          const src = normalizeSource(r["source"])
            ?? normalizeSource(r["sourceLink"])
            ?? (replyObj ? normalizeSource(replyObj["source"]) : null)
            ?? normalizeSource(topSrc);
          additions.push({
            id: nextLocalId("comp-a"), role: "assistant", text: textCandidate, source: src, sourceLink: src?.jumpUrl,
          });
        }
      }
      if (additions.length > 0) {
        const tagged = additions.map((m) => ({ ...m, id: m.id.startsWith("local-") ? m.id : `local-${m.id}` }));
        setMessages((prev) => [...prev, ...tagged]);
        setHistoryItems((prev) => [...prev, ...tagged]);
      }
    } catch {
      if (mountedRef.current) {
        setMessages((prev) => [
          ...prev,
          { id: nextLocalId("comp-err"), role: "assistant", text: "这条随身消息暂时没有送到服务端，稍后再发一次即可。" },
        ]);
      }
    } finally {
      if (mountedRef.current) setSending(false);
    }
  };

  const updateSetting = (key: keyof CompanionSettingsState, value: boolean): void => {
    const next: CompanionSettingsState = { ...settings, [key]: value };
    setSettings(next);
    void apiPost<unknown>(apiBase, "/home/companion-bubble/settings", {
      keepMainChatClean: next.keepMainChatClean,
      recordToMemory: next.recordToMemory,
    }).catch(() => {
      // 本地开关已更新，纯预览环境可能无后端。
    });
  };

  const mergeToMain = async (): Promise<void> => {
    try {
      const res = await apiPost<Record<string, unknown> | null>(apiBase, "/home/portable-history/merge-to-main", {});
      const msg = typeof res?.message === "string" && res.message ? res.message : "已并入主页上下文";
      const text = msg.includes("已并入主页上下文") ? msg : `已并入主页上下文（${msg}）`;
      setMergeError(null);
      setMergeNotice(text);
      props.onMergedToMain?.(text);
    } catch {
      setMergeNotice(null);
      setMergeError({ code: "PORTABLE_MERGE_FAILED", message: "未能并入主页上下文，请稍后重试" });
    }
  };

  const layerStyle: CSSProperties = containerMode === "fixed"
    ? { ...orbVars, position: "fixed", inset: 0, pointerEvents: "none", zIndex: 1150 }
    : { ...orbVars, position: "relative", width: "100%", height: 540, pointerEvents: "none" };
  const anchorStyle: CSSProperties = {
    ...(containerMode === "fixed"
      ? { bottom: 132, transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)` }
      : { bottom: 8 }),
    pointerEvents: "none",
  };
  const ballViewportRect = {
    left: viewportSize.width - 24 - 48 + dragOffset.x,
    top: viewportSize.height - 132 - 48 + dragOffset.y,
    width: 48,
    height: 48,
  };
  const bubblePlacement = fixed
    ? computeBubbleSafePlacement(ballViewportRect, viewportSize, { width: 360, height: 480 }, 8)
    : null;
  const bubbleStyle: CSSProperties = bubblePlacement
    ? {
        width: 360,
        height: 480,
        pointerEvents: "auto",
        position: "absolute",
        left: Math.round((bubblePlacement.left - ballViewportRect.left) * 100) / 100,
        top: Math.round((bubblePlacement.top - ballViewportRect.top) * 100) / 100,
        maxWidth: "calc(100vw - 16px)",
        transformOrigin: bubblePlacement.placement === "above" ? "bottom right" : "top right",
      }
    : { width: 360, height: 480, pointerEvents: "auto" };

  const onOrbPointerDown = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (containerMode !== "fixed" || e.button !== 0) return;
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX: dragOffset.x, originY: dragOffset.y, moved: false };
    try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* optional host support */ }
  };
  const onOrbPointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.startX, dy = e.clientY - d.startY;
    if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
    if (!d.moved) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    setDragOffset(clampOrbDragOffset(d.originX + dx, d.originY + dy, vw, vh));
  };
  const onOrbPointerUp = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!dragRef.current) return;
    const moved = dragRef.current.moved;
    dragRef.current = null;
    if (moved) suppressClickRef.current = true;
    try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* optional host support */ }
  };

  const hideOrb = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    event.preventDefault();
    setOpen(false);
    setOrbHovered(false);
    if (fixed) setOrbVisible(false);
    else setPreviewHidden(true);
  };

  if (fixed && !orbVisible) return null;
  if (!fixed && previewHidden) return null;

  return (
    <div className="sf-orb-layer" style={layerStyle} data-testid="companion-orb-layer" data-theme={orbPalette.dark ? "dark" : "light"}>
      <style>{ORB_OVERLAY_CSS}</style>
      <div className="sf-orb-anchor" data-testid="companion-orb-anchor" style={anchorStyle}>
        {open ? (
          <div
            aria-label="随身短聊"
            className="sf-orb-bubble"
            data-testid="companion-bubble"
            data-width="360"
            data-height="480"
            style={bubbleStyle}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !drawerOpen && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
              }
            }}
          >
            <div className="sf-orb-bubble-head">
              <div className="sf-orb-id">
                <span className="sf-orb-ava" aria-hidden="true"><SuperfishBrandMark size={28} /></span>
                <div className="sf-orb-title-wrap">
                  <span className="sf-orb-bubble-title">超级肥鱼 · 随身</span>
                  <span className="sf-orb-sub"><span className="sf-orb-live-dot" aria-hidden="true" />随身在线</span>
                </div>
              </div>
              <div className="sf-orb-head-btns">
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm sf-orb-icon-btn"
                  aria-label="随身聊天记录"
                  title="随身聊天记录"
                  data-testid="companion-bubble-history-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDrawerOpen((v) => !v);
                  }}
                >
                  <ClockIcon />
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm sf-orb-icon-btn"
                  aria-label="隐藏随身球"
                  title="隐藏随身球（可在设置中重新开启）"
                  data-testid="companion-bubble-hide"
                  onClick={hideOrb}
                >
                  <HideEyeIcon />
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm sf-orb-icon-btn"
                  aria-label="收起随身气泡"
                  title="收起"
                  data-testid="companion-bubble-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                  }}
                >
                  <DownChevronIcon />
                </button>
              </div>
            </div>
            <div className="sf-orb-bubble-body sf-orb-msgs" data-testid="companion-bubble-messages" ref={messagesRef}>
              {messages.length === 0 ? (
                <div className="sf-orb-empty">
                  <span className="sf-orb-empty-badge" aria-hidden="true"><SuperfishBrandMark size={30} /></span>
                  <p>随手问我项目里的事，我会带着来源回答；这里聊的内容不会刷进主页长对话。</p>
                </div>
              ) : null}
              {messages.map((m) => (
                <OrbMessageRow key={m.id} msg={m} onSourceClick={handleSourceClick} />
              ))}
            </div>
            <div className="sf-orb-bubble-foot">
              <div className="sf-orb-input-row">
                <input
                  type="text"
                  className="sf-orb-input"
                  aria-label="随身短聊输入框"
                  placeholder="问点项目上的事…"
                  data-testid="companion-bubble-input"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void sendBubble();
                    }
                  }}
                />
                <SfButton
                  variant="primary"
                  size="sm"
                  className="sf-btn sf-btn-primary sf-btn-sm sf-orb-send"
                  data-testid="companion-bubble-send"
                  disabled={sending || draft.trim().length === 0}
                  onClick={(e) => {
                    e.stopPropagation();
                    void sendBubble();
                  }}
                >
                  发送
                </SfButton>
              </div>
            </div>
          </div>
        ) : null}

        <div
          className="sf-orb-btn-wrap"
          data-testid="companion-orb-wrap"
          data-hovered={orbHovered ? "true" : "false"}
          onMouseEnter={() => setOrbHovered(true)}
          onMouseLeave={() => setOrbHovered(false)}
          onFocus={() => setOrbHovered(true)}
          onBlur={() => setOrbHovered(false)}
        >
          <button
            type="button"
            className="sf-orb-hide"
            aria-label="隐藏随身球"
            title="隐藏随身球（可在设置中重新开启）"
            data-testid="companion-orb-hide"
            onClick={hideOrb}
          >
            <span aria-hidden="true">×</span>
          </button>
          <button
            type="button"
            className="sf-orb-btn"
            aria-label="随身超级肥鱼"
            aria-expanded={open}
            data-testid="companion-orb"
            style={{ width: 48, height: 48, borderRadius: "50%", pointerEvents: "auto" }}
            onClick={(e) => {
              e.stopPropagation();
              if (suppressClickRef.current) { suppressClickRef.current = false; return; }
              setOpen((v) => !v);
            }}
            onPointerDown={onOrbPointerDown}
            onPointerMove={onOrbPointerMove}
            onPointerUp={onOrbPointerUp}
          >
            <SuperfishBrandMark size={30} />
            {unreadCount > 0 ? (
              <span className="sf-orb-badge" data-testid="companion-orb-badge">
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            ) : null}
          </button>
        </div>
      </div>

      {drawerOpen ? (
        <SfDialog
          layoutKind="reader"
          open
          title="随身聊天记录"
          width={600}
          data-testid="portable-history-drawer"
          onClose={() => setDrawerOpen(false)}
          dismissOnBackdrop
          panelClassName="sf-portable-history-dialog"
          footer={(
            <div className="sf-orb-history-footer">
              <SfButton
                variant="primary"
                size="sm"
                className="sf-btn sf-btn-primary sf-orb-merge-btn"
                data-testid="portable-merge-to-main"
                onClick={(e) => {
                  e.stopPropagation();
                  void mergeToMain();
                }}
              >
                搬到主页聊
              </SfButton>
              {mergeNotice ? (
                <Feedback key={mergeNotice.id} tone="ok" message={mergeNotice.message} onDismiss={() => setMergeNotice(null)} />
              ) : null}
              {mergeError ? (
                <Feedback
                  key={mergeError.code + mergeError.message}
                  tone="danger"
                  code={mergeError.code}
                  message={mergeError.message}
                  onDismiss={() => setMergeError(null)}
                />
              ) : null}
            </div>
          )}
        >
          <div className="sf-portable-history-body">
            <input
              type="search"
              className="sf-input sf-orb-history-search"
              aria-label="搜索随身聊天记录"
              placeholder="输入关键字搜索随身对话"
              data-testid="portable-history-search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClick={(e) => e.stopPropagation()}
            />

            <div className="sf-portable-list sf-orb-history-list" data-testid="portable-history-list">
              {(historyItems.length > 0 ? historyItems : searchQuery.trim() ? [] : messages).map((m, idx) => (
                <div
                  key={`${m.id}-${String(idx)}`}
                  className="sf-orb-history-item"
                  data-testid={`portable-history-item-${m.id}`}
                >
                  <span className="sf-orb-history-role">{m.role === "user" ? "你" : "超级肥鱼"}</span>
                  <span className="sf-orb-history-text">{m.text}</span>
                </div>
              ))}
            </div>

            <div className="sf-orb-history-settings">
              <label className="sf-switch-row sf-orb-switch-row">
                <input
                  type="checkbox"
                  data-testid="companion-setting-keep-main-clean"
                  checked={settings.keepMainChatClean}
                  onChange={(e) => updateSetting("keepMainChatClean", e.target.checked)}
                />
                <span>主页对话保持干净（不把随身闲聊刷进主页长对话）</span>
              </label>
              <label className="sf-switch-row sf-orb-switch-row">
                <input
                  type="checkbox"
                  data-testid="companion-setting-record-memory"
                  checked={settings.recordToMemory}
                  onChange={(e) => updateSetting("recordToMemory", e.target.checked)}
                />
                <span>随身对话也完整记入她的记忆与记录可查</span>
              </label>
            </div>
          </div>
        </SfDialog>
      ) : null}
    </div>
  );
}

export interface SelfSideTabViewProps {
  readonly apiBase?: string;
  readonly onOpenHome?: () => void;
  readonly onOpenSource?: (source: PortableSourceRef) => void;
}

/** Compact body for right-sidebar 「她」 tab — unified with bubble chat tokens and layout. */
export function SelfSideTabView(props: SelfSideTabViewProps): ReactElement {
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<PortableMessageItem[]>([]);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const selfPalette = useResolvedPalette("warroom");
  const selfVars = useMemo(() => tokensToCssVars(selfPalette, "warroom") as CSSProperties, [selfPalette]);
  const handleSourceClick = useCompanionSourceOpener(props);

  useEffect(() => {
    let cancelled = false;
    void apiGet<unknown>(props.apiBase, "/home/companion-bubble").then((data) => {
      if (cancelled) return;
      const list = extractMessageList(data);
      if (list) setItems(list.slice(-20));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [props.apiBase]);

  useEffect(() => {
    scrollMessagesToBottom(listRef.current);
  }, [items]);

  const send = async (): Promise<void> => {
    const text = draft.trim();
    if (!text || busy) return;
    setDraft("");
    setBusy(true);
    setItems((prev) => [...prev, { id: nextLocalId("tab-u"), role: "user", text }]);
    try {
      const res = await apiPost<Record<string, unknown>>(props.apiBase, "/home/companion-bubble/send", {
        message: text,
        text,
      });
      const answer = typeof res?.answer === "string"
        ? res.answer
        : typeof res?.reply === "string"
          ? res.reply
          : (res && typeof res.reply === "object" && res.reply !== null && typeof (res.reply as { text?: unknown }).text === "string")
            ? String((res.reply as { text: string }).text)
            : "";
      if (answer) {
        setItems((prev) => [...prev, { id: nextLocalId("tab-a"), role: "assistant", text: answer, source: normalizeSource(res?.source) }]);
      }
    } catch {
      setItems((prev) => [...prev, { id: nextLocalId("tab-err"), role: "assistant", text: "这条随身消息暂时没有送到服务端，稍后再发一次即可。" }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="sf-self-tab"
      style={{
        ...selfVars,
        background: "var(--sf-surface)",
        color: "var(--sf-ink)",
        colorScheme: selfPalette.dark ? "dark" : "light",
      }}
      data-testid="self-side-tab"
      data-theme={selfPalette.dark ? "dark" : "light"}
    >
      <style>{SELF_SIDE_TAB_CSS}</style>
      <div className="sf-self-tab-head">
        <div className="sf-self-tab-id">
          <span className="sf-self-tab-ava" aria-hidden="true"><SuperfishBrandMark size={28} /></span>
          <div>
            <div className="sf-self-tab-name">超级肥鱼</div>
            <div className="sf-self-tab-sub">同一个她 · 右栏窗口</div>
          </div>
        </div>
        {props.onOpenHome ? (
          <SfButton
            variant="secondary"
            size="sm"
            className="sf-btn sf-btn-ghost sf-btn-sm sf-self-tab-home"
            onClick={props.onOpenHome}
          >
            打开她主页
          </SfButton>
        ) : null}
      </div>
      <div className="sf-orb-msgs" ref={listRef}>
        {items.length === 0 ? (
          <div className="sf-orb-empty">
            <span className="sf-orb-empty-badge" aria-hidden="true"><SuperfishBrandMark size={30} /></span>
            <p>想问她什么都可以，这里和随身球是同一份随身对话。</p>
          </div>
        ) : null}
        {items.map((m) => <OrbMessageRow key={m.id} msg={m} onSourceClick={handleSourceClick} />)}
      </div>
      <div className="sf-self-tab-foot">
        <input
          className="sf-input sf-self-tab-input"
          aria-label="右栏随身短聊输入"
          placeholder="和她简单说两句…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void send();
          }}
        />
        <SfButton
          variant="primary"
          size="sm"
          className="sf-btn sf-btn-primary sf-btn-sm sf-self-tab-send"
          data-testid="self-side-tab-send"
          disabled={busy || !draft.trim()}
          onClick={() => void send()}
        >
          发送
        </SfButton>
      </div>
    </div>
  );
}
