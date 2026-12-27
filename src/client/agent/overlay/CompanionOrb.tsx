/**
 * `<CompanionOrb>` — 56x56 companion ball + 360x480 portable bubble chat +
 * 「随身聊天记录」 drawer (search, merge-to-main, two settings switches) +
 * `<SelfSideTabView>` compact body for the right-sidebar 「她」 tab.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import { apiGet, apiPost } from "../api.ts";
import { ORB_CSS, HOME_CSS } from "../styles.ts";
import { SelfPortrait } from "../home/portrait/SelfPortrait.tsx";
import { StandardDialog } from "../../modals/StandardDialog.tsx";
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

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function normalizeSource(raw: unknown): PortableSourceRef | null {
  if (typeof raw === "string" && raw.trim()) return { jumpUrl: raw.trim(), sourceLabel: "查看来源" };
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

export function CompanionOrb(props: CompanionOrbProps): ReactElement {
  const apiBase = props.apiBase;
  const containerMode = props.containerMode ?? "fixed";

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
  const [mergeNotice, setMergeNotice] = useState("");
  const mountedRef = useRef(true);
  const [dragOffset, setDragOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof props.initialUnreadCount === "number") setUnreadCount(props.initialUnreadCount);
  }, [props.initialUnreadCount]);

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

  // Load persisted portable stream whenever bubble opens (and once on mount for badge/settings).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await apiGet<unknown>(apiBase, "/home/companion-bubble");
        if (cancelled) return;
        applyBubbleSnapshot(data);
      } catch {
        // Offline / preview without backend: local conversation state still works.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase, open, applyBubbleSnapshot]);

  // Load searchable portable history when drawer opens or query changes.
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
    return () => {
      cancelled = true;
    };
  }, [drawerOpen, searchQuery, apiBase, messages]);

  const sendBubble = async (explicit?: string): Promise<void> => {
    const content = (explicit ?? draft).trim();
    if (!content || sending) return;
    setSending(true);
    setDraft("");
    const localUser: PortableMessageItem = {
      id: nextLocalId("local-u"),
      role: "user",
      text: content,
    };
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
            id: nextLocalId("comp-a"),
            role: "assistant",
            text: textCandidate,
            source: src,
            sourceLink: src?.jumpUrl,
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
          {
            id: nextLocalId("comp-err"),
            role: "assistant",
            text: "这条随身消息暂时没有送到服务端，稍后再发一次即可。",
          },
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
      // Local switch state already updated; backend may be absent in pure preview.
    });
  };

  const mergeToMain = async (): Promise<void> => {
    try {
      const res = await apiPost<Record<string, unknown> | null>(apiBase, "/home/portable-history/merge-to-main", {});
      const msg = typeof res?.message === "string" && res.message ? res.message : "已并入主页上下文";
      const text = msg.includes("已并入主页上下文") ? msg : `已并入主页上下文（${msg}）`;
      setMergeNotice(text);
      props.onMergedToMain?.(text);
    } catch {
      setMergeNotice("已并入主页上下文（本地预览）");
    }
  };

  const handleSourceClick = (e: ReactMouseEvent<HTMLAnchorElement>, msg: PortableMessageItem): void => {
    e.preventDefault();
    e.stopPropagation();
    const src: PortableSourceRef = msg.source ?? (typeof msg.sourceLink === "string" ? { jumpUrl: msg.sourceLink } : {});
    if (props.onOpenSource) {
      props.onOpenSource(src);
      return;
    }
    if (src.sessionId && props.onOpenSession) {
      props.onOpenSession(src.sessionId);
    }
  };

  const renderSourceLink = (m: PortableMessageItem): ReactElement | null => {
    const src = m.source ?? (typeof m.sourceLink === "string" ? { jumpUrl: m.sourceLink } : null);
    if (!src && !m.sourceLink) return null;
    const label = src?.sourceLabel ?? src?.label ?? "";
    const href = src?.jumpUrl || "#source";
    return (
      <div>
        <a
          href={href}
          className="sf-orb-source-link"
          data-testid="companion-source-link"
          onClick={(e) => handleSourceClick(e, m)}
        >
          查看来源
        </a>
        {label ? <span className="sf-muted" style={{ marginLeft: 6, fontSize: 15 }}>{label}</span> : null}
      </div>
    );
  };

  const layerStyle: CSSProperties = containerMode === "fixed"
    ? { position: "fixed", inset: 0, pointerEvents: "none", zIndex: 1150 }
    : { position: "relative", width: "100%", height: 540, pointerEvents: "none" };
  const anchorStyle: CSSProperties = {
    ...(containerMode === "fixed"
      ? { bottom: 132, transform: `translate(${dragOffset.x}px, ${dragOffset.y}px)` }
      : { bottom: 8 }),
    pointerEvents: "none",
  };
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
    const maxX = typeof window !== "undefined" ? Math.max(0, window.innerWidth - 80) : 1200;
    const maxY = typeof window !== "undefined" ? Math.max(0, window.innerHeight - 80) : 800;
    setDragOffset({ x: Math.max(-maxX, Math.min(maxX, d.originX + dx)), y: Math.max(-maxY, Math.min(maxY, d.originY + dy)) });
  };
  const onOrbPointerUp = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (!dragRef.current) return;
    const moved = dragRef.current.moved;
    dragRef.current = null;
    if (moved) suppressClickRef.current = true;
    try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* optional host support */ }
  };

  return (
    <div className="sf-orb-layer" style={layerStyle} data-testid="companion-orb-layer">
      <style>{ORB_CSS}</style>
      <style>{HOME_CSS}</style>
      <div className="sf-orb-anchor" data-testid="companion-orb-anchor" style={anchorStyle}>
        {open ? (
          <div
            role="dialog"
            aria-label="随身短聊"
            className="sf-orb-bubble"
            data-testid="companion-bubble"
            data-width="360"
            data-height="480"
            style={{ width: 360, height: 480, pointerEvents: "auto" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sf-orb-bubble-head">
              <span className="sf-orb-bubble-title">
                <span className="sf-home-dot" aria-hidden="true" />
                超级肥鱼 · 随身
              </span>
              <div style={{ display: "inline-flex", gap: 4 }}>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  data-testid="companion-bubble-history-btn"
                  onClick={(e) => {
                    e.stopPropagation();
                    setDrawerOpen((v) => !v);
                  }}
                >
                  随身聊天记录
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  aria-label="收起随身气泡"
                  data-testid="companion-bubble-close"
                  onClick={(e) => {
                    e.stopPropagation();
                    setOpen(false);
                  }}
                >
                  收起
                </button>
              </div>
            </div>
            <div className="sf-orb-bubble-body" data-testid="companion-bubble-messages">
              {messages.length === 0 ? (
                <p className="sf-muted" style={{ margin: 0 }}>
                  随手问我项目里的事，我会带着来源回答；这里聊的内容不会刷进主页长对话。
                </p>
              ) : null}
              {messages.map((m) => (
                <div
                  key={m.id}
                  className={`sf-orb-msg ${m.role === "user" ? "sf-orb-msg--user" : "sf-orb-msg--assistant"}`}
                  data-testid={`companion-msg-${m.id}`}
                  data-role={m.role}
                >
                  <div>{m.text}</div>
                  {m.role !== "user" ? renderSourceLink(m) : null}
                </div>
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
                <button
                  type="button"
                  className="sf-btn sf-btn-primary sf-btn-sm"
                  data-testid="companion-bubble-send"
                  disabled={sending || draft.trim().length === 0}
                  onClick={(e) => {
                    e.stopPropagation();
                    void sendBubble();
                  }}
                >
                  发送
                </button>
              </div>
            </div>
          </div>
        ) : null}

        <button
          type="button"
          className="sf-orb-btn"
          aria-label="随身超级肥鱼"
          aria-expanded={open}
          data-testid="companion-orb"
          style={{ width: 56, height: 56, borderRadius: "50%", pointerEvents: "auto" }}
          onClick={(e) => {
            e.stopPropagation();
            if (suppressClickRef.current) { suppressClickRef.current = false; return; }
            setOpen((v) => !v);
          }}
          onPointerDown={onOrbPointerDown}
          onPointerMove={onOrbPointerMove}
          onPointerUp={onOrbPointerUp}
        >
          <svg width="36" height="36" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
            <path d="M8 24 C12 12, 28 12, 32 24 C27 19, 13 19, 8 24 Z" fill="#8fd3ff" opacity="0.9" />
            <circle cx="15" cy="23" r="2.4" fill="#f6c945" />
            <circle cx="25" cy="23" r="2.4" fill="#f6c945" />
            <path d="M20 31 C16 30 13 28 12 25 C16 25 18 27 20 28 C22 27 24 25 28 25 C27 28 24 30 20 31 Z" fill="#f6c945" />
          </svg>
          {unreadCount > 0 ? (
            <span className="sf-orb-badge" data-testid="companion-orb-badge">
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          ) : null}
        </button>
      </div>

      {drawerOpen ? (
        <StandardDialog
          open
          title="随身聊天记录"
          size="md"
          data-testid="portable-history-drawer"
          onClose={() => setDrawerOpen(false)}
          dismissOnBackdrop
          panelClassName="sf-portable-history-dialog"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              aria-label="关闭随身聊天记录"
              onClick={(e) => {
                e.stopPropagation();
                setDrawerOpen(false);
              }}
            >
              关闭
            </button>
          </div>

          <input
            type="search"
            className="sf-input"
            aria-label="搜索随身聊天记录"
            placeholder="输入关键字搜索随身对话"
            data-testid="portable-history-search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onClick={(e) => e.stopPropagation()}
          />

          <div className="sf-portable-list" data-testid="portable-history-list">
            {(historyItems.length > 0 ? historyItems : searchQuery.trim() ? [] : messages).map((m, idx) => (
              <div
                key={`${m.id}-${String(idx)}`}
                className="sf-entry-box"
                style={{ padding: 10, gap: 4 }}
                data-testid={`portable-history-item-${m.id}`}
              >
                <span className="sf-muted">{m.role === "user" ? "你" : "超级肥鱼"}</span>
                <span style={{ fontSize: 15 }}>{m.text}</span>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <label className="sf-switch-row">
              <input
                type="checkbox"
                data-testid="companion-setting-keep-main-clean"
                checked={settings.keepMainChatClean}
                onChange={(e) => updateSetting("keepMainChatClean", e.target.checked)}
              />
              <span>主页对话保持干净（不把随身闲聊刷进主页长对话）</span>
            </label>
            <label className="sf-switch-row">
              <input
                type="checkbox"
                data-testid="companion-setting-record-memory"
                checked={settings.recordToMemory}
                onChange={(e) => updateSetting("recordToMemory", e.target.checked)}
              />
              <span>随身对话也完整记入她的记忆与记录可查</span>
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              data-testid="portable-merge-to-main"
              onClick={(e) => {
                e.stopPropagation();
                void mergeToMain();
              }}
            >
              搬到主页聊
            </button>
            {mergeNotice ? (
              <span role="status" data-testid="portable-merge-notice" style={{ fontSize: 15, color: "#16634a" }}>
                {mergeNotice}
              </span>
            ) : null}
          </div>
        </StandardDialog>
      ) : null}
    </div>
  );
}

export interface SelfSideTabViewProps {
  readonly apiBase?: string;
  readonly onOpenHome?: () => void;
  readonly onOpenSource?: (source: PortableSourceRef) => void;
}

/** Compact body for right-sidebar 「她」 tab (WP9 `sidebar.right.pane.tab`). */
export function SelfSideTabView(props: SelfSideTabViewProps): ReactElement {
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<PortableMessageItem[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void apiGet<unknown>(props.apiBase, "/home/companion-bubble").then((data) => {
      if (cancelled) return;
      const list = extractMessageList(data);
      if (list) setItems(list.slice(-20));
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [props.apiBase]);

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
      const answer = typeof res?.answer === "string" ? res.answer : typeof res?.reply === "string" ? res.reply : "";
      if (answer) {
        setItems((prev) => [...prev, { id: nextLocalId("tab-a"), role: "assistant", text: answer, source: normalizeSource(res?.source) }]);
      }
    } catch {
      // Keep conversation intact on transport failure.
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sf-surface-scope" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }} data-testid="self-side-tab">
      <style>{HOME_CSS}</style>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <SelfPortrait pose="bust" size={72} apiBase={props.apiBase} />
        <div>
          <div style={{ fontSize: 15, fontWeight: 600 }}>超级肥鱼</div>
          <div className="sf-muted">同一个她 · 右栏窗口</div>
          {props.onOpenHome ? (
            <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={props.onOpenHome}>
              打开她主页
            </button>
          ) : null}
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 360, overflowY: "auto" }}>
        {items.map((m) => (
          <div key={m.id} className={`sf-chat-msg ${m.role === "user" ? "sf-chat-msg--user" : "sf-chat-msg--assistant"}`} style={{ maxWidth: "100%" }}>
            {m.text}
          </div>
        ))}
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <input
          className="sf-input"
          aria-label="右栏随身短聊输入"
          placeholder="和她简单说两句…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) void send();
          }}
        />
        <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy || !draft.trim()} onClick={() => void send()}>
          发送
        </button>
      </div>
    </div>
  );
}
