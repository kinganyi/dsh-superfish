/**
 * `<HomeView>` — Sample 3A One Self home page.
 * - First impression: `<SelfPortrait>` + single `<h1>` greeting (no KPI banner, no forbidden slogan).
 * - Body card + 4 windows of one self (`data-testid="one-self-bodies"`).
 * - Four-in-one 「等你拍板」 inbox with inline human grant cards (no raw JSON, no unlimited grant).
 * - Pinned projects, continuous inline-grant long chat with image paste, habit proposal card.
 */
import { roomStyle } from "./roomStyle.ts";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type ChangeEvent as ReactChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { SfSurfaceScope } from "../../platform/surface-scope.tsx";
import { Feedback, FeedbackLayer, useFeedback } from "../../components/Feedback.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { apiGet, apiPost, safeHumanText } from "../api.ts";
import { HOME_CSS } from "../styles.ts";
import {
  DEFAULT_BODIES,
  DEFAULT_HOME_GREETING,
  DEFAULT_INBOX_COUNTS,
  DEFAULT_PINNED_PROJECTS,
  type HomeBodyItem,
  type HomeChatAttachment,
  type HomeChatResponsePayload,
  type HomeOverview,
  type HabitProposalPayload,
  type InboxCounts,
  type InboxDecisionAction,
  type InboxFilter,
  type InboxItem,
  type InboxKind,
  type PinnedProject,
  type PortableSourceRef,
} from "../types.ts";
import { SelfPortrait, PortraitDirectionShowcase } from "./portrait/SelfPortrait.tsx";
import { HabitProposalCard } from "./HabitProposalCard.tsx";
import { ManageSelfModal } from "./ManageSelfModal.tsx";
import { CompanionOrb } from "../overlay/CompanionOrb.tsx";

/** Chat POSTs may wait on a real model turn; the transport's 12s default used to cut replies off. */
export const HOME_CHAT_TIMEOUT_MS = 180_000;

export interface HomeViewProps {
  readonly apiBase?: string;
  /** @deprecated 引导入口已迁至主壳 Star 左侧，本组件不再渲染 */
  readonly onboarding?: ReactElement;
  readonly initialOverview?: Partial<HomeOverview>;
  readonly initialInboxItems?: readonly InboxItem[];
  readonly initialProposal?: HabitProposalPayload | null;
  readonly portraitAssetMap?: Record<string, string>;
  /** Gate-Sample 预览：16:9 纯背景底图 URL（不传时保持原 hero 行为）。 */
  readonly heroBackgroundUrl?: string;
  /** Gate-Sample 预览：在背景底图上独立叠放立绘（约 left 61% 底边，不裁金尾）。 */
  readonly heroPortraitOverlay?: boolean;
  /** Gate-Sample 预览：hero 区左侧的一行温暖问候引导短句（不新增 h1）。 */
  readonly heroGreetingLine?: string;
  readonly onOpenProjectResult?: (projectKey: string, krHint?: string) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly onOpenSource?: (source: PortableSourceRef) => void;
  readonly compact?: boolean;
  /** 生产宿主在同一 SfDialog 内切换「管理她」视图；提供后本组件不自渲染管理弹窗。 */
  readonly onOpenManageSelf?: () => void;
}

type FlowEntry =
  | {
      readonly type: "msg";
      readonly key: string;
      readonly serverId?: string;
      readonly role: "user" | "assistant";
      readonly text: string;
      readonly demoModeLabel?: string;
      readonly attachments?: readonly HomeChatAttachment[];
    }
  | {
      readonly type: "grant";
      readonly key: string;
      readonly cardId: string;
      readonly requestId: string;
      readonly title: string;
      readonly actionText: string;
      readonly reasonText?: string;
      readonly state: "pending" | "allowed" | "denied";
      readonly statusLabel: string;
    };

let homeSeq = 0;
function nextKey(prefix: string): string {
  homeSeq += 1;
  return `${prefix}-${String(homeSeq)}`;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function toFiniteCount(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : fallback;
}

function pickCounts(raw: unknown, fallback: InboxCounts): InboxCounts {
  const r = asRecord(raw);
  if (!r) return fallback;
  return {
    artifact: toFiniteCount(r["artifact"], fallback.artifact),
    grant: toFiniteCount(r["grant"], fallback.grant),
    memory: toFiniteCount(r["memory"], fallback.memory),
    question: toFiniteCount(r["question"], fallback.question),
  };
}

function deriveCountsFromItems(items: readonly InboxItem[]): InboxCounts {
  return {
    artifact: items.filter((i) => i.kind === "artifact").length,
    grant: items.filter((i) => i.kind === "grant").length,
    memory: items.filter((i) => i.kind === "memory").length,
    question: items.filter((i) => i.kind === "question").length,
  };
}

function normalizeKind(v: unknown): InboxKind {
  return v === "artifact" || v === "grant" || v === "memory" || v === "question" ? v : "artifact";
}

function normalizeInboxItem(raw: unknown, index: number): InboxItem | null {
  const r = asRecord(raw);
  if (!r) return null;
  const title = typeof r["title"] === "string" ? r["title"] : "待处理事项";
  const summaryText = safeHumanText(r["summaryText"] ?? r["summary"] ?? r["text"], "");
  const sourceLabel = typeof r["sourceLabel"] === "string" ? r["sourceLabel"] : "SuperFish";
  const id = typeof r["id"] === "string" && r["id"] ? r["id"] : `inbox-${String(index)}-${title.slice(0, 6)}`;
  const gd = asRecord(r["grantDetail"]);
  const item: InboxItem = {
    id,
    kind: normalizeKind(r["kind"]),
    title: safeHumanText(title, "待处理事项"),
    summaryText,
    sourceLabel,
    projectKey: typeof r["projectKey"] === "string" ? r["projectKey"] : undefined,
    krHint: typeof r["krHint"] === "string" ? r["krHint"] : typeof r["krId"] === "string" ? r["krId"] : undefined,
    grantDetail: gd
      ? {
          actionHumanText: safeHumanText(gd["actionHumanText"], summaryText || "执行一项操作"),
          reasonText: safeHumanText(gd["reasonText"], ""),
          impactText: safeHumanText(gd["impactText"], ""),
          targetName: typeof gd["targetName"] === "string" ? gd["targetName"] : undefined,
          targetDesc: typeof gd["targetDesc"] === "string" ? gd["targetDesc"] : undefined,
        }
      : undefined,
  };
  return item;
}

function extractInboxItems(raw: unknown): InboxItem[] | null {
  const r = asRecord(raw);
  const arr = Array.isArray(raw) ? raw : r && Array.isArray(r["items"]) ? r["items"] : null;
  if (!arr) return null;
  const out: InboxItem[] = [];
  arr.forEach((item, idx) => {
    const normalized = normalizeInboxItem(item, idx);
    if (normalized) out.push(normalized);
  });
  return out;
}

function normalizeOverview(raw: unknown, prev: HomeOverview): HomeOverview {
  const r = asRecord(raw);
  if (!r) return prev;
  const bodiesRaw = Array.isArray(r["bodies"]) ? r["bodies"] : null;
  const bodies: readonly HomeBodyItem[] = bodiesRaw
    ? bodiesRaw
        .map((b, i) => {
          const br = asRecord(b);
          if (!br) return null;
          return {
            key: typeof br["key"] === "string" ? br["key"] : `body-${String(i)}`,
            label: typeof br["label"] === "string" ? br["label"] : "窗口",
            statusText: typeof br["statusText"] === "string" ? br["statusText"] : "在线",
            online: typeof br["online"] === "boolean" ? br["online"] : true,
          } as HomeBodyItem;
        })
        .filter((b): b is HomeBodyItem => b !== null)
    : prev.bodies;

  const pinnedRaw = Array.isArray(r["pinnedProjects"]) ? r["pinnedProjects"] : null;
  const mapPinned = (arr: unknown[] | null): readonly PinnedProject[] | undefined => {
    if (!arr) return undefined;
    const out: PinnedProject[] = [];
    for (const p of arr) {
      const pr = asRecord(p);
      if (!pr || typeof pr["projectKey"] !== "string") continue;
      out.push({
        projectKey: pr["projectKey"],
        title: typeof pr["title"] === "string" ? pr["title"] : pr["projectKey"],
        pendingCount: toFiniteCount(pr["pendingCount"], 0),
        latestArtifactName: typeof pr["latestArtifactName"] === "string" ? pr["latestArtifactName"] : "",
        krHint: typeof pr["krHint"] === "string" ? pr["krHint"] : undefined,
        krId: typeof pr["krId"] === "string" ? pr["krId"] : undefined,
      });
    }
    return out;
  };

  const cap = asRecord(r["capabilitySummary"]);
  const pm = asRecord(r["portraitAssetMap"]);
  const portraitAssetMap: Record<string, string> = { ...(prev.portraitAssetMap ?? {}) };
  if (pm) {
    for (const [k, v] of Object.entries(pm)) {
      if (typeof v === "string") portraitAssetMap[k] = v;
    }
  }

  return {
    personaVersion: typeof r["personaVersion"] === "string" && r["personaVersion"] ? r["personaVersion"] : prev.personaVersion,
    onlineLabel: typeof r["onlineLabel"] === "string" && r["onlineLabel"] ? r["onlineLabel"] : prev.onlineLabel,
    capabilitySummary: {
      mounted: cap ? toFiniteCount(cap["mounted"], prev.capabilitySummary.mounted) : prev.capabilitySummary.mounted,
      needConfirm: cap ? toFiniteCount(cap["needConfirm"], prev.capabilitySummary.needConfirm) : prev.capabilitySummary.needConfirm,
    },
    bodies: bodies.length > 0 ? bodies : prev.bodies,
    greeting: typeof r["greeting"] === "string" && r["greeting"].trim() ? r["greeting"] : prev.greeting,
    inboxCounts: pickCounts(r["inboxCounts"], prev.inboxCounts),
    pinnedProjects: mapPinned(pinnedRaw) ?? prev.pinnedProjects,
    allProjects: mapPinned(Array.isArray(r["allProjects"]) ? (r["allProjects"] as unknown[]) : null) ?? prev.allProjects,
    portraitAssetMap,
    portableEnabled: typeof r["portableEnabled"] === "boolean" ? r["portableEnabled"] : prev.portableEnabled,
    pendingProposal: prev.pendingProposal,
  };
}

function stripLabelPrefix(text: string, label: string): string {
  const re = new RegExp(`^\\s*${label}\\s*[:：]\\s*`);
  return text.replace(re, "");
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "图片";
  if (size < 1024) return `${String(size)} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function looksLikeHabitInstruction(text: string): boolean {
  return text.includes("以后") && (text.includes("摘要") || text.includes("派活") || text.includes("习惯") || text.includes("记住"));
}

/**
 * Map backend `/home/chat` messages (full history) into flow entries.
 * - `inline_decision` rows are internal state and never become chat bubbles.
 * - Message keys are deterministic (`srv-<messageId>`), so replayed history never duplicates.
 * - `demoModeLabel` comes from the message itself or its turn (only a real demo turn shows the label).
 */
function mapServerMessagesToFlow(rawMessages: unknown, rawTurns?: unknown): FlowEntry[] {
  const labelByTurn = new Map<string, string>();
  if (Array.isArray(rawTurns)) {
    for (const rawTurn of rawTurns) {
      const tr = asRecord(rawTurn);
      if (tr && typeof tr["turnId"] === "string" && typeof tr["demoModeLabel"] === "string") {
        labelByTurn.set(tr["turnId"], tr["demoModeLabel"]);
      }
    }
  }
  if (!Array.isArray(rawMessages)) return [];
  const out: FlowEntry[] = [];
  for (const rawMessage of rawMessages) {
    const m = asRecord(rawMessage);
    if (!m) continue;
    const text = typeof m["text"] === "string" ? m["text"] : typeof m["content"] === "string" ? m["content"] : "";
    const kind = typeof m["kind"] === "string" && m["kind"] ? m["kind"] : "text";
    if (kind === "inline_decision") continue;
    const serverId = typeof m["messageId"] === "string" && m["messageId"]
      ? m["messageId"]
      : typeof m["id"] === "string" && m["id"]
        ? m["id"]
        : undefined;
    const parsedAttachments = Array.isArray(m["attachments"])
      ? (m["attachments"] as readonly HomeChatAttachment[])
      : undefined;
    if (text.trim()) {
      if (m["role"] === "user") {
        if (kind === "text") {
          out.push({
            type: "msg",
            key: serverId ? `srv-${serverId}` : nextKey("u"),
            role: "user",
            text,
            ...(serverId ? { serverId } : {}),
            ...(parsedAttachments ? { attachments: parsedAttachments } : {}),
          });
        }
      } else {
        const turnId = typeof m["turnId"] === "string" && m["turnId"] ? m["turnId"] : undefined;
        const demoModeLabel = typeof m["demoModeLabel"] === "string"
          ? m["demoModeLabel"]
          : turnId
            ? labelByTurn.get(turnId)
            : undefined;
        out.push({
          type: "msg",
          key: serverId ? `srv-${serverId}` : nextKey("a"),
          role: "assistant",
          text,
          ...(serverId ? { serverId } : {}),
          ...(demoModeLabel ? { demoModeLabel } : {}),
          ...(parsedAttachments ? { attachments: parsedAttachments } : {}),
        });
      }
    }
    const card = asRecord(m["inlineGrantCard"]);
    if (card) out.push(buildInlineGrantEntry(card));
  }
  return out;
}

/**
 * Idempotent merge of a POST response's full history into the optimistic local flow.
 * The server replays every turn on each POST, so already-known serverIds / grant keys are skipped,
 * and the optimistic user bubble is bound to its serverId instead of appending a second bubble.
 */
function mergeFlowEntries(prev: FlowEntry[], incoming: FlowEntry[], currentUserText: string): FlowEntry[] {
  const next: FlowEntry[] = prev.map((e) => ({ ...e }));
  const serverIds = new Set<string>();
  const keys = new Set<string>();
  for (const e of next) {
    keys.add(e.key);
    if (e.type === "msg" && e.serverId) serverIds.add(e.serverId);
  }
  const trimmedUser = currentUserText.trim();
  for (const e of incoming) {
    if (e.type === "msg" && e.role === "user") {
      if (e.serverId && serverIds.has(e.serverId)) continue;
      if (trimmedUser && e.text.trim() === trimmedUser) {
        for (let i = next.length - 1; i >= 0; i -= 1) {
          const candidate = next[i]!;
          if (
            candidate.type === "msg"
            && candidate.role === "user"
            && !candidate.serverId
            && candidate.text.trim() === trimmedUser
          ) {
            if (e.serverId) {
              next[i] = { ...candidate, serverId: e.serverId };
              serverIds.add(e.serverId);
            }
            break;
          }
        }
        continue;
      }
    }
    if (e.type === "msg" && e.serverId && serverIds.has(e.serverId)) continue;
    if (e.type === "grant" && keys.has(e.key)) continue;
    next.push(e);
    if (e.type === "msg" && e.serverId) serverIds.add(e.serverId);
    keys.add(e.key);
  }
  return next;
}

const INBOX_CHIPS: ReadonlyArray<{ readonly key: InboxFilter; readonly label: string }> = [
  { key: "all", label: "全部" },
  { key: "artifact", label: "成果待验收" },
  { key: "grant", label: "授权请求" },
  { key: "memory", label: "记忆与知识提案" },
  { key: "question", label: "提问待回答" },
];

const KIND_BADGE_LABEL: Readonly<Record<InboxKind, string>> = {
  artifact: "成果待验收",
  grant: "授权请求",
  memory: "记忆提案",
  question: "提问",
};

const BASE_OVERVIEW: HomeOverview = {
  personaVersion: "v3",
  onlineLabel: "在线",
  capabilitySummary: { mounted: 0, needConfirm: 0 },
  bodies: DEFAULT_BODIES,
  greeting: DEFAULT_HOME_GREETING,
  inboxCounts: DEFAULT_INBOX_COUNTS,
  pinnedProjects: DEFAULT_PINNED_PROJECTS,
  portraitAssetMap: {},
};

export function HomeView(props: HomeViewProps): ReactElement {
  const apiBase = props.apiBase;
  const navigator = useSuperfishNavigator();

  const [overview, setOverview] = useState<HomeOverview>(() =>
    normalizeOverview(props.initialOverview, BASE_OVERVIEW),
  );
  const [inboxItems, setInboxItems] = useState<InboxItem[]>(() => [...(props.initialInboxItems ?? [])]);
  const [inboxCounts, setInboxCounts] = useState<InboxCounts>(() =>
    props.initialOverview?.inboxCounts
      ? pickCounts(props.initialOverview.inboxCounts, DEFAULT_INBOX_COUNTS)
      : DEFAULT_INBOX_COUNTS,
  );
  const inboxLoadedRef = useRef(false);

  const [filter, setFilter] = useState<InboxFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [decidingIds, setDecidingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const { notice, setNotice, error, setError } = useFeedback();

  const [showAllProjects, setShowAllProjects] = useState(false);
  const [place,go] = useState("对话");
  const [manageOpen, setManageOpen] = useState(false);
  const [orbPreviewOn, setOrbPreviewOn] = useState(false);
  const [portraitPreviewOn, setPortraitPreviewOn] = useState(false);

  // Chat state
  const [flow, setFlow] = useState<FlowEntry[]>([]);
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<HomeChatAttachment[]>([]);
  const [sendingChat, setSendingChat] = useState(false);
  const [tempSessionCount, setTempSessionCount] = useState(0);
  const localMutationSeqRef = useRef(0);

  // Proposal state — NEVER auto-advanced by any timer.
  const [proposal, setProposal] = useState<HabitProposalPayload | null>(
    props.initialProposal
    ?? (props.initialOverview?.pendingProposal as HabitProposalPayload | null | undefined)
    ?? null,
  );

  useEffect(() => {
    if (props.initialProposal) setProposal(props.initialProposal);
  }, [props.initialProposal]);

  // Restore the saved chat history when the view mounts (re-open no longer starts blank).
  // A late response must never overwrite anything the user has already done locally.
  useEffect(() => {
    const seqAtMount = localMutationSeqRef.current;
    let cancelled = false;
    void (async () => {
      try {
        const raw = await apiGet<unknown>(apiBase, "/home/chat");
        if (cancelled || localMutationSeqRef.current !== seqAtMount) return;
        const r = asRecord(raw);
        if (r && Array.isArray(r["messages"])) {
          setFlow(mapServerMessagesToFlow(r["messages"], r["turns"]));
        }
      } catch {
        // Silent: history hydration must never pop an error or block chatting.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  // Initial hydration from real API.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const ov = await apiGet<unknown>(apiBase, "/home/overview");
        if (cancelled) return;
        setOverview((prev) => {
          const next = normalizeOverview(ov, prev);
          if (!inboxLoadedRef.current) {
            setInboxCounts(next.inboxCounts);
          }
          return next;
        });
        const ovProposal = asRecord(ov)?.["proposal"] ?? asRecord(ov)?.["habitProposal"] ?? asRecord(ov)?.["pendingProposal"];
        const pr = asRecord(ovProposal);
        if (pr && typeof pr["proposalId"] === "string" && typeof pr["habitText"] === "string") {
          setProposal((prev) =>
            prev ?? {
              proposalId: pr["proposalId"] as string,
              habitText: pr["habitText"] as string,
              evidenceQuote: typeof pr["evidenceQuote"] === "string" ? pr["evidenceQuote"] : "",
              status: typeof pr["status"] === "string" ? pr["status"] : "proposed",
            },
          );
        }
      } catch {
        // Fallback greeting/bodies/projects stay visible.
      }
    })();

    void (async () => {
      try {
        const raw = await apiGet<unknown>(apiBase, "/home/inbox?kind=all");
        if (cancelled) return;
        const items = extractInboxItems(raw);
        const r = asRecord(raw);
        inboxLoadedRef.current = true;
        if (items !== null) {
          setInboxItems(items);
          setInboxCounts(r?.["counts"] ? pickCounts(r["counts"], deriveCountsFromItems(items)) : deriveCountsFromItems(items));
        } else if (r?.["counts"]) {
          setInboxCounts(pickCounts(r["counts"], inboxCounts));
        }
      } catch {
        // Keep initial items if caller supplied them.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [apiBase]);

  const handleFilterClick = (nextFilter: InboxFilter): void => {
    setFilter(nextFilter);
    // Refresh server truth for the chosen tab while keeping other kinds intact for local counts.
    void (async () => {
      try {
        const raw = await apiGet<unknown>(apiBase, `/home/inbox?kind=${encodeURIComponent(nextFilter)}`);
        const items = extractInboxItems(raw);
        const r = asRecord(raw);
        if (r?.["counts"]) setInboxCounts((prev) => pickCounts(r["counts"], prev));
        if (items !== null && nextFilter !== "all") {
          const subset = items.filter((i) => i.kind === nextFilter);
          setInboxItems((prev) => {
            const others = prev.filter((i) => i.kind !== nextFilter);
            return [...others, ...subset];
          });
          // If server echoed all kinds instead of only subset, replace matching kind entries.
          if (items.some((i) => i.kind !== nextFilter)) {
            setInboxItems(items);
          }
        } else if (items !== null && nextFilter === "all") {
          setInboxItems(items);
        }
      } catch {
        // Local filtered list already reflects existing items.
      }
    })();
  };

  const handleInboxDecide = async (item: InboxItem, action: InboxDecisionAction): Promise<void> => {
    if (decidingIds.has(item.id)) return;
    setDecidingIds((prev) => new Set(prev).add(item.id));
    try {
      const res = await apiPost<Record<string, unknown>>(apiBase, "/home/inbox/decide", {
        itemId: item.id,
        action,
      });
      const r = asRecord(res);
      const removedId = typeof r?.["removedId"] === "string" ? r["removedId"] : item.id;
      setInboxItems((prev) => prev.filter((i) => i.id !== removedId && i.id !== item.id));
      setInboxCounts((prev) => {
        if (r?.["counts"]) return pickCounts(r["counts"], prev);
        return {
          ...prev,
          [item.kind]: Math.max(0, prev[item.kind] - 1),
        };
      });
      if (expandedId === item.id) setExpandedId(null);
      if (action === "deny") {
        const txt = typeof r?.["feedbackText"] === "string" ? r["feedbackText"] : "";
        setNotice(txt && !txt.includes("已允许") ? txt : "已拒绝这次请求");
      } else {
        const txt = typeof r?.["feedbackText"] === "string" ? r["feedbackText"] : "";
        setNotice(txt.includes("已允许，她正在继续") ? txt : "已允许，她正在继续");
      }
    } catch {
      setError({ code: "HOME_INBOX_DECIDE_FAILED", message: "这条授权暂时没有处理成功，请再试一次。" });
    } finally {
      setDecidingIds((prev) => {
        const next = new Set(prev);
        next.delete(item.id);
        return next;
      });
    }
  };

  const openProjectResult = (projectKey: string, krHint?: string): void => {
    if (props.onOpenProjectResult) {
      props.onOpenProjectResult(projectKey, krHint);
      return;
    }
    try {
      navigator.navigate({ type: "project", key: projectKey, view: "results", ...(krHint ? { krId: krHint } : {}) });
    } catch {
      // Navigator bus optional.
    }
  };

  const decideInlineGrant = async (entry: Extract<FlowEntry, { type: "grant" }>, allow: boolean): Promise<void> => {
    localMutationSeqRef.current += 1;
    if (entry.state !== "pending") return;
    const action = allow ? "allow" : "deny";
    try {
      const res = await apiPost<Record<string, unknown>>(apiBase, "/home/chat/inline-decide", {
        cardId: entry.cardId,
        requestId: entry.requestId,
        itemId: entry.requestId,
        action,
        decision: action,
      });
      const r = asRecord(res);
      const serverLabel = r && typeof r["statusLabel"] === "string" ? r["statusLabel"] : "";
      const label = allow
        ? serverLabel.includes("已允许") ? serverLabel : "已允许 · 已执行"
        : "已拒绝 · 未执行";
      setFlow((prev) =>
        prev.map((e) =>
          e.type === "grant" && e.key === entry.key
            ? { ...e, state: allow ? "allowed" : "denied", statusLabel: label }
            : e,
        ),
      );
    } catch {
      setError({ code: "HOME_GRANT_FAILED", message: "对话里的授权卡暂时没有响应，消息都已为你保留，请再点一次。" });
    }
  };

  const sendHomeMessage = async (): Promise<void> => {
    localMutationSeqRef.current += 1;
    const text = draft.trim();
    const atts = attachments;
    if ((!text && atts.length === 0) || sendingChat) return;
    setSendingChat(true);
    setDraft("");
    setAttachments([]);

    const userEntry: FlowEntry = {
      type: "msg",
      key: nextKey("u"),
      role: "user",
      text: text || `（发送了 ${String(atts.length)} 张图片）`,
      attachments: atts.length > 0 ? atts : undefined,
    };
    setFlow((prev) => [...prev, userEntry]);

    try {
      const res = await apiPost<HomeChatResponsePayload>(apiBase, "/home/chat", {
        message: text,
        attachments: atts.map((a) => ({ name: a.name, mime: a.mime, sizeText: a.sizeText })),
      }, HOME_CHAT_TIMEOUT_MS);
      const r = asRecord(res);
      const incoming = mapServerMessagesToFlow(
        res.messages,
        res.turns ?? (typeof r?.["demoModeLabel"] === "string"
          ? [{ turnId: res?.turnId, demoModeLabel: r["demoModeLabel"] }]
          : undefined),
      );
      if (incoming.length === 0) {
        const fallbackReply = [r?.["answer"], r?.["reply"], r?.["replyText"]].find(
          (v): v is string => typeof v === "string" && v.trim().length > 0,
        );
        if (fallbackReply) {
          incoming.push({
            type: "msg",
            key: nextKey("a"),
            role: "assistant",
            text: fallbackReply,
          });
        }
      }
      const card = asRecord(r?.["inlineGrantCard"]);
      if (card) {
        const cardEntry = buildInlineGrantEntry(card);
        const alreadyListed = incoming.some((e) => e.type === "grant" && e.key === cardEntry.key);
        if (!alreadyListed) incoming.push(cardEntry);
      }
      setFlow((prev) => mergeFlowEntries(prev, incoming, text));

      const tempCount = typeof r?.["tempSessionCount"] === "number" ? r["tempSessionCount"] : undefined;
      if (typeof tempCount === "number") setTempSessionCount(tempCount);

      const directProposal = asRecord(r?.["proposal"]) ?? asRecord(r?.["habitProposal"]);
      if (directProposal && typeof directProposal["proposalId"] === "string") {
        setProposal({
          proposalId: directProposal["proposalId"] as string,
          habitText: typeof directProposal["habitText"] === "string" ? directProposal["habitText"] : "派活前先给 3 行摘要",
          evidenceQuote: typeof directProposal["evidenceQuote"] === "string" ? directProposal["evidenceQuote"] : text,
          status: typeof directProposal["status"] === "string" ? directProposal["status"] : "proposed",
          createdAt: typeof directProposal["createdAt"] === "string" ? directProposal["createdAt"] : undefined,
        });
      } else if (text && looksLikeHabitInstruction(text)) {
        try {
          const pr = await apiPost<Record<string, unknown> | null>(apiBase, "/home/producers/reflect", { quote: text });
          const prr = asRecord(pr);
          setProposal({
            proposalId: prr && typeof prr["proposalId"] === "string" ? prr["proposalId"] : nextKey("proposal"),
            habitText: prr && typeof prr["habitText"] === "string" ? prr["habitText"] : "派活前先给 3 行摘要",
            evidenceQuote: prr && typeof prr["evidenceQuote"] === "string" && text.includes(prr["evidenceQuote"])
              ? prr["evidenceQuote"]
              : text,
            status: "proposed",
          });
        } catch {
          // Local deterministic proposal preview — still strictly `proposed` and never auto-adopted.
          setProposal({
            proposalId: nextKey("proposal"),
            habitText: "派活前先给 3 行摘要",
            evidenceQuote: text,
            status: "proposed",
          });
        }
      }
    } catch {
      setFlow((prev) => [
        ...prev,
        {
          type: "msg",
          key: nextKey("err"),
          role: "assistant",
          text: "这条消息暂时没送到服务端，之前的内容都已为你保留，可以再发一次。",
        },
      ]);
    } finally {
      setSendingChat(false);
    }
  };

  const onPasteChat = (e: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const cd = e.clipboardData;
    if (!cd) return;
    const pickedFiles: File[] = [];
    const items = cd.items ? Array.from(cd.items) : [];
    for (const item of items) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) pickedFiles.push(f);
      }
    }
    if (pickedFiles.length === 0 && cd.files && cd.files.length > 0) {
      pickedFiles.push(...Array.from(cd.files));
    }
    const textData = cd.getData ? (cd.getData("text/plain") || cd.getData("text")) : "";
    if (pickedFiles.length === 0 && !textData) return;
    e.preventDefault();
    if (pickedFiles.length > 0) {
      const nextAtts = pickedFiles.slice(0, 9).map((f) => ({
        name: f.name || "粘贴截图.png",
        mime: f.type || "image/png",
        sizeText: formatBytes(f.size),
      }));
      setAttachments((prev) => [...prev, ...nextAtts].slice(0, 9));
    }
    if (textData) setDraft((prev) => prev + textData);
  };

  const onPickFiles = (e: ReactChangeEvent<HTMLInputElement>): void => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    if (files.length === 0) return;
    setAttachments((prev) => [
      ...prev,
      ...files.map((f) => ({ name: f.name, mime: f.type || "image/png", sizeText: formatBytes(f.size) })),
    ].slice(0, 9));
    e.target.value = "";
  };

  const onChatKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void sendHomeMessage();
    }
  };

  const visibleInbox = useMemo(
    () => (filter === "all" ? inboxItems : inboxItems.filter((i) => i.kind === filter)),
    [filter, inboxItems],
  );

  const totalInboxCount = inboxCounts.artifact + inboxCounts.grant + inboxCounts.memory + inboxCounts.question;
  const personaLabel = overview.personaVersion.startsWith("v") ? overview.personaVersion : `v${overview.personaVersion}`;
  const portraitAssetMap = props.portraitAssetMap ?? overview.portraitAssetMap;
  const pinnedTop = overview.pinnedProjects.slice(0, 3);
  const allProjectsList = overview.allProjects ?? overview.pinnedProjects;

  const renderInboxCard = (item: InboxItem): ReactElement => {
    const isExpanded = expandedId === item.id;
    const isDeciding = decidingIds.has(item.id);
    const gd = item.grantDetail;
    const actionText = safeHumanText(gd?.actionHumanText ?? item.summaryText, "她想执行一项需要确认的操作");
    const reasonText = stripLabelPrefix(safeHumanText(gd?.reasonText, ""), "为什么");
    const impactText = stripLabelPrefix(safeHumanText(gd?.impactText, ""), "影响范围");

    return (
      <div
        key={item.id}
        className={`sf-inbox-card${isDeciding ? " sf-inbox-card--collapsing" : ""}`}
        data-testid={`inbox-item-${item.id}`}
        data-kind={item.kind}
        data-deciding={isDeciding ? "true" : "false"}
      >
        <button
          type="button"
          className="sf-inbox-row-btn"
          aria-expanded={isExpanded}
          data-testid={`inbox-row-${item.id}`}
          onClick={() => setExpandedId((prev) => (prev === item.id ? null : item.id))}
        >
          <div>
            <div className="sf-inbox-title">{item.title}</div>
            <div className="sf-inbox-summary">{safeHumanText(item.summaryText, item.title)}</div>
            <div className="sf-muted" style={{ marginTop: 4 }}>来源：{item.sourceLabel}</div>
          </div>
          <span className={`sf-badge${item.kind === "grant" ? " sf-badge-accent" : ""}`}>
            {KIND_BADGE_LABEL[item.kind]}
          </span>
        </button>

        {isExpanded ? (
          item.kind === "grant" ? (
            <div className="sf-grant-card" data-testid={`grant-card-${item.id}`}>
              <div className="sf-grant-detail-box">
                <div style={{ fontSize: 15, fontWeight: 600, color: "var(--sf-ink, #17262f)" }} data-testid={`grant-action-${item.id}`}>
                  {actionText}
                </div>
                {reasonText ? (
                  <div>
                    <span className="sf-muted">为什么：</span>
                    <span data-testid={`grant-reason-${item.id}`}>{reasonText}</span>
                  </div>
                ) : null}
                {impactText ? (
                  <div>
                    <span className="sf-muted">影响范围：</span>
                    <span data-testid={`grant-impact-${item.id}`}>{impactText}</span>
                  </div>
                ) : null}
                {gd?.targetName ? (
                  <div className="sf-muted">
                    目标对象：{gd.targetName}{gd.targetDesc ? `（${safeHumanText(gd.targetDesc, "")}）` : ""}
                  </div>
                ) : null}
              </div>
              <div className="sf-grant-actions">
                <button
                  type="button"
                  className="sf-btn sf-btn-primary sf-btn-sm"
                  disabled={isDeciding}
                  data-testid={`grant-allow-once-${item.id}`}
                  onClick={() => void handleInboxDecide(item, "allow_once")}
                >
                  允许这一次
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-sm"
                  disabled={isDeciding}
                  data-testid={`grant-allow-session-${item.id}`}
                  onClick={() => void handleInboxDecide(item, "allow_session")}
                >
                  本会话内同类都允许
                </button>
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  disabled={isDeciding}
                  data-testid={`grant-deny-${item.id}`}
                  onClick={() => void handleInboxDecide(item, "deny")}
                >
                  拒绝
                </button>
              </div>
            </div>
          ) : (
            <div className="sf-grant-card">
              <div className="sf-grant-detail-box">
                <div>{safeHumanText(item.summaryText, "点击查看详情")}</div>
              </div>
              <div className="sf-grant-actions">
                {item.kind === "artifact" ? (
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary sf-btn-sm"
                    onClick={() => openProjectResult(item.projectKey ?? "yanwen", item.krHint)}
                  >
                    去成果台看看
                  </button>
                ) : null}
                <button
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  onClick={() => setExpandedId(null)}
                >
                  收起
                </button>
              </div>
            </div>
          )
        ) : null}
      </div>
    );
  };

  return (
    <SfSurfaceScope density="full" zone="home" className="sf-home-scope">
      <style>{HOME_CSS}{roomStyle}</style>
      <FeedbackLayer>
      <div className="sf-home-view" data-testid="home-view">
        <header className="sf-home-toolbar">
          <nav aria-label="超级肥鱼">
            {["对话","待办","项目","身份与状态"].map(item=>
              <button type="button" className="sf-btn sf-btn-ghost" key={item} aria-pressed={!orbPreviewOn && !portraitPreviewOn && place===item}
                onClick={()=>{setOrbPreviewOn(false);setPortraitPreviewOn(false);go(item)}}>
                {item}{item==="待办" && totalInboxCount>0 ? " · "+totalInboxCount : ""}
              </button>)}
          </nav>
          <div className="sf-home-toolbar-actions">
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              aria-pressed={orbPreviewOn}
              data-testid="toggle-orb-preview"
              onClick={() => { setPortraitPreviewOn(false);setOrbPreviewOn(v=>!v) }}
            >
              随身模式
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              aria-pressed={portraitPreviewOn}
              data-testid="toggle-portrait-showcase"
              onClick={() => { setOrbPreviewOn(false);setPortraitPreviewOn(v=>!v) }}
            >
              立绘预览
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              data-testid="open-manage-self"
              onClick={() => {
                if (props.onOpenManageSelf) props.onOpenManageSelf();
                else setManageOpen(true);
              }}
            >
              管理她
            </button>
          </div>
        </header>

        {notice ? (
          <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />
        ) : null}
        {error ? (
          <Feedback
            key={error.code + error.message}
            tone="danger"
            code={error.code}
            message={error.message}
            onDismiss={() => setError(null)}
          />
        ) : null}

        {/* 3A Step 1: Hero first impression — exactly one <h1> on the whole page */}
        <section
          className="sf-home-hero"
          data-testid="home-hero"
          aria-label="她的问候"
          style={
            props.heroBackgroundUrl
              ? { position: "relative", overflow: "hidden", aspectRatio: "16 / 9", minHeight: 320, alignItems: "flex-end" }
              : undefined
          }
        >
          {props.heroBackgroundUrl ? (
            <>
              <img
                src={props.heroBackgroundUrl}
                alt=""
                aria-hidden="true"
                data-testid="home-hero-bg"
                style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", zIndex: 0 }}
              />
              <div
                aria-hidden="true"
                data-testid="home-hero-shade"
                style={{
                  position: "absolute",
                  inset: 0,
                  zIndex: 1,
                  background: "linear-gradient(90deg, rgba(8, 18, 36, 0.78) 0%, rgba(8, 18, 36, 0.45) 48%, rgba(8, 18, 36, 0.05) 72%)",
                }}
              />
            </>
          ) : null}
          {props.heroBackgroundUrl && props.heroPortraitOverlay ? (
            <div
              data-testid="home-hero-portrait-overlay"
              style={{ position: "absolute", left: "62%", bottom: 4, zIndex: 2, pointerEvents: "none" }}
            >
              <SelfPortrait pose="full" mood="calm" assetMap={portraitAssetMap} apiBase={apiBase} size={290} height={510} />
            </div>
          ) : (
            <SelfPortrait
              pose="full"
              mood={proposal ? "thinking" : "calm"}
              assetMap={portraitAssetMap}
              apiBase={apiBase}
              size={176}
            />
          )}
          <div
            className="sf-home-hero-copy"
            style={props.heroBackgroundUrl ? { position: "relative", zIndex: 3, maxWidth: "55%" } : undefined}
          >
            {props.heroGreetingLine ? (
              <p style={{ margin: 0, fontSize: 15, color: props.heroBackgroundUrl ? "#dbe8ff" : undefined }}>
                {props.heroGreetingLine}
              </p>
            ) : null}
            <h1 style={props.heroBackgroundUrl ? { color: "#ffffff" } : undefined}>
              {overview.greeting || DEFAULT_HOME_GREETING}
            </h1>

          </div>
        </section>

        <div className="sf-concourse" data-preview={orbPreviewOn || portraitPreviewOn}>
          <div hidden={orbPreviewOn || portraitPreviewOn} className="sf-room-views">
        <section className="sf-card" hidden={place!=="身份与状态"} aria-labelledby="sf-body-card-title">
          <div className="sf-section-head">
            <h2 id="sf-body-card-title">身份与能力</h2>
            <span className="sf-badge sf-badge-accent">{overview.onlineLabel}</span>
          </div>
          <div className="sf-self-summary-grid">
            <div className="sf-kv-list" data-testid="self-persona-card">
              <div className="sf-kv-row">
                <span className="sf-kv-label">人格与品味版本</span>
                <span className="sf-kv-value" data-testid="persona-version">{personaLabel}</span>
              </div>
              <div className="sf-kv-row">
                <span className="sf-kv-label">在线状态</span>
                <span className="sf-kv-value">{overview.onlineLabel}</span>
              </div>
            </div>
            <div data-testid="one-self-bodies">
              <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 12 }}>出现场合</div>
              <div className="sf-bodies-grid">
                {overview.bodies.map((b) => (
                  <div key={b.key} className="sf-body-tile" data-body-key={b.key} data-online={b.online ? "true" : "false"}>
                    <span className="sf-body-tile-title">{b.label}</span>
                    <span className="sf-body-tile-status">
                      <span
                        className="sf-home-dot"
                        aria-hidden="true"
                        style={{ background: b.online ? "var(--sf-ok, #16856b)" : "var(--sf-ink-3, #94a3b8)" }}
                      />
                      {b.statusText || (b.online ? "在线" : "未开启")}
                    </span>
                  </div>
                ))}
              </div>
              <p className="sf-muted" style={{ margin: "12px 0 0" }}>
                这些都是同一个她在不同地方的窗口——记忆、性格和习惯都来自同一个她。
              </p>
            </div>
          </div>
        </section>

        {/* 3A Step 3: Four-in-one inbox */}
        <section className="sf-card" hidden={place!=="待办"} aria-labelledby="sf-inbox-title" data-testid="home-inbox">
          <div className="sf-section-head">
            <h2 id="sf-inbox-title">等你拍板</h2>
            <span className="sf-muted">点开授权请求可原地看清人话说明并决定</span>
          </div>
          <div className="sf-chip-row" role="group" aria-label="收件箱分类筛选">
            {INBOX_CHIPS.map((chip) => {
              const count = chip.key === "all" ? totalInboxCount : inboxCounts[chip.key];
              return (
                <button
                  key={chip.key}
                  type="button"
                  className="sf-chip"
                  aria-pressed={filter === chip.key}
                  data-testid={`inbox-chip-${chip.key}`}
                  onClick={() => handleFilterClick(chip.key)}
                >
                  <span>{chip.label}</span>
                  <span className="sf-chip-count" data-testid={`inbox-count-${chip.key}`}>{count}</span>
                </button>
              );
            })}
          </div>
          <div className="sf-inbox-list" data-testid="inbox-list">
            {visibleInbox.length === 0 ? (
              <p className="sf-muted" data-testid="inbox-empty" style={{ margin: 0, padding: "8px 0" }}>
                这一类暂时没有等你处理的事。
              </p>
            ) : null}
            {visibleInbox.map(renderInboxCard)}
          </div>
        </section>

        {/* Habit proposal card (3A step 8) — shown above chat when present */}
        {proposal && place==="对话" ? (
          <HabitProposalCard
            key={proposal.proposalId}
            proposal={proposal}
            apiBase={apiBase}
            onDecided={(next) => setProposal((current) => current?.proposalId === next.proposalId ? next : current)}
          />
        ) : null}

        {/* 3A Step 4: Pinned projects */}
        <section className="sf-card" hidden={place!=="项目"} aria-labelledby="sf-pinned-title" data-testid="home-pinned-projects">
          <div className="sf-section-head">
            <h2 id="sf-pinned-title">钉住的项目</h2>
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              aria-expanded={showAllProjects}
              data-testid="toggle-all-projects"
              onClick={() => setShowAllProjects((v) => !v)}
            >
              全部项目
            </button>
          </div>
          {!pinnedTop.length && <p className="sf-muted">还没有置顶项目，可以从全部项目里找。</p>}
          <div className="sf-pinned-row">
            {pinnedTop.map((p) => (
              <button
                key={p.projectKey}
                type="button"
                className="sf-pinned-card"
                data-testid={`pinned-project-${p.projectKey}`}
                onClick={() => openProjectResult(p.projectKey, p.krHint ?? p.krId)}
              >
                <span className="sf-pinned-title">{p.title}</span>
                <span className="sf-muted">待你验收 {p.pendingCount} 项</span>
                <span style={{ fontSize: 15, color: "var(--sf-ink-2, #3d4f5b)" }}>
                  最新交付：{p.latestArtifactName || "暂无"}
                </span>
              </button>
            ))}
          </div>
          {showAllProjects ? (
            <div className="sf-entry-box" data-testid="all-projects-list" style={{ marginTop: 16 }}>
              {allProjectsList.map((p) => (
                <button
                  key={p.projectKey}
                  type="button"
                  className="sf-btn sf-btn-ghost sf-btn-sm"
                  style={{ justifyContent: "space-between" }}
                  onClick={() => openProjectResult(p.projectKey, p.krHint ?? p.krId)}
                >
                  <span>{p.title}</span>
                  <span className="sf-muted">待验收 {p.pendingCount}</span>
                </button>
              ))}
            </div>
          ) : null}
        </section>

        {/* 3A Step 5: Continuous long chat with inline grant cards */}
        <section className="sf-card" hidden={place!=="对话"} aria-labelledby="sf-chat-title" data-testid="home-chat">
          <div className="sf-section-head">
            <h2 id="sf-chat-title">和她聊聊</h2>
            <span className="sf-chat-status-pill" data-testid="temp-session-status" data-temp-sessions={tempSessionCount}>
              {tempSessionCount ? `临时会话 ${tempSessionCount}` : overview.onlineLabel}
            </span>
          </div>

          <div className="sf-chat-messages" data-testid="home-chat-messages">
            {flow.length === 0 ? (
              <p className="sf-muted" style={{ margin: "8px 0", fontSize: 15 }}>
                不用先做任何初始化，直接跟我说话就好。可以聊聊你手头在做的事，或者告诉我希望我以后记住的习惯。
              </p>
            ) : null}
            {flow.map((entry) =>
              entry.type === "msg" ? (
                <div
                  key={entry.key}
                  className={`sf-chat-msg ${entry.role === "user" ? "sf-chat-msg--user" : "sf-chat-msg--assistant"}`}
                  data-testid={`home-chat-msg-${entry.key}`}
                  data-role={entry.role}
                >
                  <div>{entry.text}</div>
                  {entry.attachments && entry.attachments.length > 0 ? (
                    <div className="sf-attach-row">
                      {entry.attachments.map((a, idx) => (
                        <span key={`${a.name}-${String(idx)}`} className="sf-attach-chip">{a.name}</span>
                      ))}
                    </div>
                  ) : null}
                  {entry.role === "assistant" && entry.demoModeLabel === "样板本地演示流（非外部模型调用）" ? (
                    <span className="sf-muted" style={{ fontSize: 15 }}>样板本地演示流（非外部模型调用）</span>
                  ) : null}
                </div>
              ) : (
                <div
                  key={entry.key}
                  className="sf-inbox-card"
                  style={{ alignSelf: "stretch", maxWidth: "100%" }}
                  data-grant-card="inline"
                  data-card-key={entry.key}
                  data-state={entry.state}
                  data-testid={`chat-inline-grant-${entry.key}`}
                >
                  <div className="sf-grant-detail-box" style={{ padding: "12px 16px 4px" }}>
                    <div style={{ fontWeight: 600 }}>工具授权 · {entry.title}</div>
                    <div style={{ fontSize: 15, color: "var(--sf-ink-2, #3d4f5b)" }}>{entry.actionText}</div>
                    {entry.reasonText ? <div className="sf-muted">原因：{entry.reasonText}</div> : null}
                  </div>
                  <div className="sf-grant-actions" style={{ padding: "8px 16px 12px" }}>
                    {entry.state === "pending" ? (
                      <>
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary sf-btn-sm"
                          data-testid={`chat-grant-allow-${entry.key}`}
                          onClick={() => void decideInlineGrant(entry, true)}
                        >
                          允许
                        </button>
                        <button
                          type="button"
                          className="sf-btn sf-btn-ghost sf-btn-sm"
                          data-testid={`chat-grant-deny-${entry.key}`}
                          onClick={() => void decideInlineGrant(entry, false)}
                        >
                          拒绝
                        </button>
                      </>
                    ) : (
                      <span
                        className={`sf-badge ${entry.state === "allowed" ? "sf-badge-accent" : ""}`}
                        data-testid={`chat-grant-status-${entry.key}`}
                        data-status-badge="inline-grant"
                      >
                        {entry.statusLabel}
                      </span>
                    )}
                  </div>
                </div>
              ),
            )}
          </div>

          <div className="sf-chat-composer">
            {attachments.length > 0 ? (
              <div className="sf-attach-row" data-testid="home-chat-attachments">
                {attachments.map((a, idx) => (
                  <span key={`${a.name}-${String(idx)}`} className="sf-attach-chip" data-testid="home-attachment-chip">
                    {a.name}（{a.sizeText}）
                    <button
                      type="button"
                      aria-label={`移除附件 ${a.name}`}
                      className="sf-btn sf-btn-ghost sf-btn-sm" style={{ width: 32, height: 32, minWidth: 32, padding: 0, fontSize: 15 }}
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <textarea
              className="sf-textarea"
              aria-label="主页对话输入框"
              placeholder="输入想说的话，支持 Ctrl+V 粘贴图片和长文本…"
              data-testid="home-chat-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={onPasteChat}
              onKeyDown={onChatKeyDown}
            />
            <div className="sf-chat-composer-foot">
              <div style={{ display: "inline-flex", alignItems: "center", gap: 12 }}>
                <label className="sf-btn sf-btn-ghost sf-btn-sm" style={{ cursor: "pointer", margin: 0 }}>
                  添加图片
                  <input
                    type="file"
                    accept="image/*"
                    multiple
                    aria-label="添加图片附件"
                    data-testid="home-chat-file-input"
                    style={{ display: "none" }}
                    onChange={onPickFiles}
                  />
                </label>
                <span className="sf-muted">支持粘贴图片与长文本</span>
              </div>
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                data-testid="home-chat-send"
                disabled={sendingChat || (draft.trim().length === 0 && attachments.length === 0)}
                onClick={() => void sendHomeMessage()}
              >
                发送
              </button>
            </div>
          </div>
        </section>

          </div>
        {orbPreviewOn ? (
          <section className="sf-card" data-testid="home-orb-preview-section">
            <div className="sf-section-head">
              <h2>随身模式预览</h2>
              <span className="sf-muted">拖动试试她在窗口里的位置</span>
            </div>
            <div className="sf-orb-preview-box">
              <CompanionOrb
                apiBase={apiBase}
                containerMode="relative"
                onOpenSource={props.onOpenSource}
                onOpenSession={props.onOpenSession}
              />
            </div>
          </section>
        ) : null}

        {portraitPreviewOn ? (
          <PortraitDirectionShowcase
            assetMap={portraitAssetMap}
            apiBase={apiBase}
          />
        ) : null}

        </div>
        {props.onOpenManageSelf ? null : (
          <ManageSelfModal
            open={manageOpen}
            onClose={() => setManageOpen(false)}
            apiBase={apiBase}
          />
        )}
      </div>
      </FeedbackLayer>
    </SfSurfaceScope>
  );
}

function buildInlineGrantEntry(card: Record<string, unknown>): FlowEntry {
  const cardId = typeof card["cardId"] === "string" && card["cardId"]
    ? card["cardId"]
    : typeof card["id"] === "string" && card["id"]
      ? card["id"]
      : nextKey("card");
  const requestId = typeof card["requestId"] === "string" && card["requestId"]
    ? card["requestId"]
    : typeof card["ticketId"] === "string" && card["ticketId"]
      ? card["ticketId"]
      : cardId;
  const actionText = safeHumanText(
    card["actionHumanText"] ?? card["summaryText"] ?? card["argsSummary"] ?? card["targetDesc"],
    "执行一项工具操作",
  );
  return {
    type: "grant",
    key: `card-${cardId}`,
    cardId,
    requestId,
    title: safeHumanText(card["title"] ?? card["displayNameZh"] ?? card["capabilityName"] ?? card["displayName"], "工具操作确认"),
    actionText,
    reasonText: typeof card["reasonText"] === "string" ? card["reasonText"] : undefined,
    state: "pending",
    statusLabel: "",
  };
}
