import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { Glyph } from "../components/Icons.tsx";
import { Seascape } from "../components/Seascape.tsx";
import { SessionLog } from "./projects/SessionLog.tsx";
import { ProjectLibrary } from "./projects/ProjectLibrary.tsx";
import { projectStyles } from "./projects/styles.ts";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  acceptKrDelivery,
  adoptLegacyKr,
  approveKrProposal,
  fetchSuperfish,
  rejectKrDelivery,
  rejectKrProposal,
  reopenKr,
  retireKr,
  type BotBriefDto,
  type FetchResult,
  type KrDeliveryDto,
  type KrProposalDto,
  type ProjectDetailDto,
  type ProjectKeyResultDto,
  type ProjectMembershipDto,
  type ProjectRosterDto,
  type ProjectSummaryDto,
  type RoomMessageDto,
  type SessionDto,
} from "../api.ts";
import { BusyLabel } from "../components/BusyLabel.tsx";
import {
  Badge,
  CoordTag,
  ElectronicTrack4,
  ErrorBanner,
  StatusDot,
} from "../components/Primitives.tsx";
import { ProjectSwitcher, type ProjectSwitcherOption } from "../components/ProjectSwitcher.tsx";
import { peekSuperfishCache, uiMemory } from "../cache.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { GoalProposalBanner } from "./projects/GoalProposalBanner.tsx";
import { PatrolFollowupsPanel } from "./projects/PatrolFollowupsPanel.tsx";
import { ProjectManageDrawer, type ManageDrawerTab } from "./projects/ProjectManageDrawer.tsx";
import { QuestionTicketCard } from "./projects/QuestionTicketCard.tsx";
import { SteeringConsole } from "./projects/SteeringConsole.tsx";
import {
  KR_DELIVERY_LIFECYCLE_LABEL,
  formalKrCounts,
  formatKrTime,
  krCanReopen,
  krDeliveryLifecycleTone,
  krKindLabel,
  krLifecycleMeta,
  krProposalKindLabel,
  krRequiredKindsLabel,
  krValidationReason,
  latestKrDelivery,
  visibleFormalKrs,
} from "./projects/krView.ts";
import {
  KR_DELIVERY_REJECT_NOTE,
  KR_RETIRE_NOTE,
  PROPOSAL_REJECT_NOTE,
  buildLegacyAdoptPayload,
  krCanRetire,
  krDeliveryAcceptBlock,
  krDeliveryTarget,
  pendingProposalList,
  submittedDeliveries,
} from "./projects/krQuickActions.ts";
import { summarizeOwnerAttention } from "./projects/projectAttention.ts";
import { shouldRefreshKrDetail, shouldRefreshProjectDetail } from "./projects/krRefresh.ts";
import {
  KrDeliveryReverifyButton,
  KrDeliveryWithdrawButton,
  KrProposeButton,
  KrReviseButton,
  KrSubmitDeliveryButton,
} from "./projects/KrLifecycleActions.tsx";

const STATUS_ZH: Readonly<Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" }>> = {
  active: { label: "推进中", tone: "ok" },
  paused: { label: "已暂停", tone: "warn" },
  archived: { label: "已归档", tone: "neutral" },
};

function shortProjectCoord(projectId: string): string {
  const m = /(\d+)$/.exec(projectId);
  return `PRJ·${m ? m[1].padStart(2, "0") : projectId.slice(-2).toUpperCase()}`;
}

/** KR list separator policy: a group's first row never draws a top border; later rows keep the hairline. */
function krRowBorderTop(index: number): string {
  return index === 0 ? "none" : "1px solid var(--sf-hairline)";
}

function extractGoalHeadline(markdown: string | null | undefined, fallback: string): string {
  if (!markdown) return fallback;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(">") || line.startsWith("-") || /^\d+\./.test(line)) {
      continue;
    }
    return line;
  }
  return fallback;
}

/** `/bots/brief` changes rarely: reuse the SWR copy for a minute across writes. */
const BOTS_BRIEF_STALE_MS = 60_000;

export function ProjectsPage(props: {
  readonly requestedKey?: string | null;
  readonly onCredential?: (id: string) => void;
  readonly libraryItemId?: string | null;
  readonly onKeyHandled?: () => void;
  /** Keep-Alive gate: while the tab is hidden no polling / hidden refresh runs. */
  readonly isActive?: boolean;
  readonly openSession?: (sessionId: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [projects, setProjects] = useState<readonly ProjectSummaryDto[]>([]);
  const [bots, setBots] = useState<readonly BotBriefDto[]>([]);
  const [unassigned, setUnassigned] = useState<readonly SessionDto[]>([]);
  /** Restored from module-level UI memory so a panel remount lands on the same project. */
  const [selectedKey, setSelectedKey] = useState<string>(() => uiMemory.lastProjectKey);
  const [detail, setDetail] = useState<ProjectDetailDto | null>(null);
  const [roster, setRoster] = useState<ProjectRosterDto | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly RoomMessageDto[]>([]);
  const [chatFocus, setChatFocus] = useState<boolean>(false);
  const projBodyRef = useRef<HTMLDivElement>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const { notice, setNotice, error, setError } = useFeedback();

  const [view, setView] = useState<"streams" | "results">("streams");
  const [attentionOpen, setAttentionOpen] = useState(true);
  // Collapsible KR list under streams (expanded when <= 4)
  const [krExpanded, setKrExpanded] = useState<boolean>(true);
  // Inline Owner KR actions: one serialized action at a time + inline two-step confirm key.
  const [krBusy, setKrBusy] = useState<string | null>(null);
  const [krConfirm, setKrConfirm] = useState<string | null>(null);
  const krBusyRef = useRef<string | null>(null);
  const krSectionRef = useRef<HTMLElement>(null);
  // Active inline attention item id (null = compact 1-line summary rows so streams stay above the fold)
  const [expandedAttentionId, setExpandedAttentionId] = useState<string | null>(null);
  // Unified Glass Drawer for all management / creation / editing actions
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [library, setLibrary] = useState<{ projectKey: string; itemId?: string } | null>(null);
  const [drawerTab, setDrawerTab] = useState<ManageDrawerTab>("goal");

  // Selection changes synchronously, before its request resolves. Late detail,
  // roster and send callbacks must never switch the log back to an old room.
  const selectedProjectRef = useRef(selectedKey);
  const selectedRoomRef = useRef<string | null>(null);
  /** Monotonic guards: a slow response can never overwrite a newer selection. */
  const detailSeqRef = useRef<number>(0);
  /** Guards only the lightweight live detail refresh; a full loadDetail invalidates it. */
  const liveDetailSeqRef = useRef<number>(0);
  const rosterSeqRef = useRef<number>(0);
  const roomSeqRef = useRef<number>(0);

  const toggleChatFocus = useCallback((): void => {
    setChatFocus((on) => !on);
  }, []);

  /**
   * `/bots/brief` is a near-static roster summary that every write used to
   * re-request. Serve it from the 60s SWR entry and only hit the host when stale
   * (any `/bots` write invalidates the entry, so renames still show up instantly).
   */
  const loadBotBrief = useCallback(async (): Promise<FetchResult<readonly BotBriefDto[]>> => {
    const cached = peekSuperfishCache<readonly BotBriefDto[]>("/bots/brief");
    if (cached && Date.now() - cached.fetchedAt < BOTS_BRIEF_STALE_MS) {
      return { ok: true, data: cached.data, durationMs: cached.durationMs, ts: cached.ts };
    }
    return fetchSuperfish<readonly BotBriefDto[]>("/bots/brief");
  }, []);

  const loadList = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    const [pRes, bRes, sRes] = await Promise.all([
      fetchSuperfish<readonly ProjectSummaryDto[]>("/projects"),
      loadBotBrief(),
      fetchSuperfish<readonly SessionDto[]>("/sessions?unassigned=1"),
    ]);
    if (!pRes.ok) {
      if (!silent) {
        setError({ code: pRes.code, message: pRes.message });
        setLoading(false);
      }
      return;
    }
    setProjects(pRes.data);
    if (bRes.ok) setBots(bRes.data);
    if (sRes.ok) setUnassigned(sRes.data);
    if (!silent) setLoading(false);
    setSelectedKey((prev) => {
      if (prev && pRes.data.some((x) => x.key === prev)) return prev;
      return pRes.data.find((x) => x.status === "active")?.key ?? pRes.data[0]?.key ?? "";
    });
  }, [loadBotBrief]);

  const loadRoster = useCallback(async (key: string, silent = false): Promise<ProjectRosterDto | null> => {
    const seq = ++rosterSeqRef.current;
    if (!key) {
      setRoster(null);
      return null;
    }
    const res = await fetchSuperfish<ProjectRosterDto>(`/projects/${encodeURIComponent(key)}/roster`);
    if (seq !== rosterSeqRef.current) return null;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `岗位花名册加载失败：${res.message}` });
      }
      return null;
    }
    setRoster(res.data);
    return res.data;
  }, []);

  const selectRoom = useCallback((roomId: string | null): boolean => {
    if (selectedRoomRef.current === roomId) return false;
    roomSeqRef.current++;
    selectedRoomRef.current = roomId;
    setSelectedRoomId(roomId);
    setMessages([]);
    return true;
  }, []);

  const loadRoomMessages = useCallback(async (roomId: string, silent = false): Promise<void> => {
    if (roomId !== selectedRoomRef.current) return;
    const seq = ++roomSeqRef.current;
    const res = await fetchSuperfish<readonly RoomMessageDto[]>(`/rooms/${encodeURIComponent(roomId)}/messages`);
    if (seq !== roomSeqRef.current) return;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `讨论组消息加载失败：${res.message}` });
      }
      return;
    }
    setMessages(res.data);
  }, []);

  const loadDetail = useCallback(async (key: string): Promise<void> => {
    if (key !== selectedProjectRef.current) return;
    liveDetailSeqRef.current++;
    const seq = ++detailSeqRef.current;
    const roomSeq = roomSeqRef.current;
    if (!key) {
      rosterSeqRef.current++;
      setDetail(null);
      setRoster(null);
      selectRoom(null);
      return;
    }
    const [dRes, rosterData] = await Promise.all([
      fetchSuperfish<ProjectDetailDto>(`/projects/${encodeURIComponent(key)}`),
      loadRoster(key, true),
    ]);
    if (seq !== detailSeqRef.current) return;
    if (!dRes.ok) {
      setError({ code: dRes.code, message: dRes.message });
      return;
    }
    setError(null);
    setDetail(dRes.data);

    const steeringRoomId = dRes.data.steeringRoom?.roomId ?? null;
    const defaultRoom = steeringRoomId ?? dRes.data.rooms[0]?.roomId ?? null;
    const currentRoomId = selectedRoomRef.current;
    if (currentRoomId && roomSeq !== roomSeqRef.current) return;
    const nextRoomId =
      currentRoomId && dRes.data.rooms.some((r) => r.roomId === currentRoomId) ? currentRoomId : defaultRoom;
    selectRoom(nextRoomId);
    if (!nextRoomId) return;
    // The roster snapshot already carries the steering room's message log: mirror
    // it instead of firing a duplicate `GET /rooms/:id/messages`.
    if (rosterData && steeringRoomId && nextRoomId === steeringRoomId) {
      roomSeqRef.current++;
      setMessages(rosterData.steeringMessages);
      return;
    }
    await loadRoomMessages(nextRoomId);
  }, [loadRoster, loadRoomMessages, selectRoom]);

  /**
   * Lightweight live refresh of `detail` only: overview attention (proposals / tickets / KR)
   * and the KR drawer. Rooms, roster selection, messages, loading flags and local form drafts
   * stay untouched; failures stay silent so background polling never flashes an error banner.
   */
  const loadLiveDetail = useCallback(async (key: string): Promise<void> => {
    if (!key || key !== selectedProjectRef.current) return;
    const seq = ++liveDetailSeqRef.current;
    const res = await fetchSuperfish<ProjectDetailDto>(`/projects/${encodeURIComponent(key)}`);
    if (seq !== liveDetailSeqRef.current || key !== selectedProjectRef.current) return;
    if (!res.ok) return;
    setDetail(res.data);
  }, []);

  /** Opening the KR drawer (or switching to its tab) refreshes detail immediately. */
  const refreshKrOnOpen = useCallback((tab: ManageDrawerTab): void => {
    if (!shouldRefreshKrDetail(true, tab, props.isActive !== false, selectedProjectRef.current)) return;
    void loadDetail(selectedProjectRef.current);
    props.onOverviewChanged?.();
  }, [loadDetail, props.isActive, props.onOverviewChanged]);

  const openDrawer = useCallback((tab: ManageDrawerTab): void => {
    setDrawerTab(tab);
    setDrawerOpen(true);
    refreshKrOnOpen(tab);
  }, [refreshKrOnOpen]);

  const changeDrawerTab = useCallback((tab: ManageDrawerTab): void => {
    setDrawerTab(tab);
    refreshKrOnOpen(tab);
  }, [refreshKrOnOpen]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Leaving the kept-alive projects tab must also release the focus layer.
  useEffect(() => {
    if (props.isActive === false) setChatFocus(false);
  }, [props.isActive]);

  // Focus mode expands ONLY inside the SuperFish content area (.sf-main), never the whole
  // DSH window. Fixed coordinates follow that rectangle; content-area siblings are inert
  // while the SuperFish mast/status bar and the DSH sidebar stay reachable.
  useEffect(() => {
    if (!chatFocus) return;
    const body = projBodyRef.current;
    if (!body) return;
    const main = body.closest(".sf-main");
    if (!(main instanceof HTMLElement)) return;
    const host = body.closest(".sf-project");
    const varsHost = host instanceof HTMLElement ? host : body;
    const updateBounds = (): void => {
      const rect = main.getBoundingClientRect();
      const top = Math.max(0, Math.round(rect.top));
      const left = Math.max(0, Math.round(rect.left));
      const width = Math.max(0, Math.round(Math.min(rect.width, window.innerWidth - left)));
      const height = Math.max(0, Math.round(Math.min(rect.height, window.innerHeight - top)));
      varsHost.style.setProperty("--sf-focus-top", top + "px");
      varsHost.style.setProperty("--sf-focus-left", left + "px");
      varsHost.style.setProperty("--sf-focus-width", width + "px");
      varsHost.style.setProperty("--sf-focus-height", height + "px");
    };
    updateBounds();
    const raf = window.requestAnimationFrame(updateBounds);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(updateBounds) : null;
    observer?.observe(main);
    const mast = body.closest(".sf-root")?.querySelector(".sf-mast");
    if (mast instanceof HTMLElement) observer?.observe(mast);
    window.addEventListener("resize", updateBounds);
    window.addEventListener("scroll", updateBounds, true);
    window.visualViewport?.addEventListener("resize", updateBounds);
    const touched: HTMLElement[] = [];
    let node: HTMLElement | null = body;
    while (node && node !== main) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const child of Array.from(parent.children)) {
        if (child === node || !(child instanceof HTMLElement)) continue;
        if (child.classList.contains("sf-feedback-stack")) continue;
        if (!child.hasAttribute("inert")) {
          touched.push(child);
          child.setAttribute("inert", "");
        }
      }
      node = parent;
    }
    const blockOutsideScroll = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Node) || !main.contains(target) || body.contains(target)) return;
      event.preventDefault();
    };
    window.addEventListener("wheel", blockOutsideScroll, { passive: false });
    window.addEventListener("touchmove", blockOutsideScroll, { passive: false });
    return () => {
      window.cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", updateBounds);
      window.removeEventListener("scroll", updateBounds, true);
      window.visualViewport?.removeEventListener("resize", updateBounds);
      for (const el of touched) el.removeAttribute("inert");
      window.removeEventListener("wheel", blockOutsideScroll);
      window.removeEventListener("touchmove", blockOutsideScroll);
      varsHost.style.removeProperty("--sf-focus-top");
      varsHost.style.removeProperty("--sf-focus-left");
      varsHost.style.removeProperty("--sf-focus-width");
      varsHost.style.removeProperty("--sf-focus-height");
    };
  }, [chatFocus]);

  useEffect(() => {
    selectedProjectRef.current = selectedKey;
    setChatFocus(false);
    setView("streams");
    setAttentionOpen(true);
    setDetail(null);
    setExpandedAttentionId(null);
    setKrConfirm(null);
    selectRoom(null);
    setRoster(null);
    void loadDetail(selectedKey);
    // A blank key is a legitimate state (no project yet); `loadDetail("")` clears detail.
  }, [selectedKey, loadDetail, selectRoom]);

  // Gentle serialized 4-second polling, gated by the keep-alive `isActive` flag so a
  // hidden tab issues zero requests. The roster snapshot doubles as the live log of
  // the steering room, so a steering-room viewer never fires `GET /rooms/:id/messages`.
  usePolling(
    async () => {
      if (!selectedKey || selectedKey !== selectedProjectRef.current) return;
      const roomSeq = roomSeqRef.current;
      const unassignedPromise = fetchSuperfish<readonly SessionDto[]>("/sessions?unassigned=1");
      const data = await loadRoster(selectedKey, true);
      const unassignedRes = await unassignedPromise;
      if (unassignedRes.ok && selectedProjectRef.current === selectedKey) {
        setUnassigned(unassignedRes.data);
      }
      // Reuse this serialized 4s tick to re-fetch the lightweight project detail whenever the
      // overview is visible (drawer closed) or the KR drawer tab is open: async AI proposals /
      // deliveries update the header "待你处理" count without any user mutation or tab switch.
      // Other open drawer tabs are skipped so e.g. an in-progress goal draft is never reset.
      if (shouldRefreshProjectDetail(drawerOpen, drawerTab, props.isActive !== false, selectedKey)) {
        await loadLiveDetail(selectedKey);
      }
      if (!data || roomSeq !== roomSeqRef.current) return;
      const roomId = selectedRoomRef.current;
      const mainRoomId = data.steeringRoom?.roomId ?? null;
      if (mainRoomId && roomId === mainRoomId) {
        roomSeqRef.current++;
        setMessages(data.steeringMessages);
      } else if (roomId) {
        await loadRoomMessages(roomId, true);
      }
    },
    { enabled: props.isActive !== false && Boolean(selectedKey), intervalMs: 4000 },
  );

  // Coming back to a kept-alive tab: refresh silently (no loading flags, no flash).
  const wasActiveRef = useRef<boolean>(props.isActive !== false);
  useEffect(() => {
    const active = props.isActive !== false;
    const resumed = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!resumed) return;
    void loadList(true);
    if (selectedKey) void loadDetail(selectedKey);
  }, [props.isActive, selectedKey, loadList, loadDetail]);

  useEffect(() => {
    if (!props.requestedKey) return;
    setSelectedKey(props.requestedKey);
    if (props.libraryItemId) {
      setDrawerOpen(false);
      setChatFocus(false);
    }
    setLibrary(props.libraryItemId ? { projectKey: props.requestedKey, itemId: props.libraryItemId } : null);
    props.onKeyHandled?.();
  }, [props.requestedKey, props.libraryItemId, props.onKeyHandled]);

  useEffect(() => {
    if (props.isActive === false) setLibrary(null);
  }, [props.isActive]);

  // Remember the human's project so the next panel mount lands here directly.
  useEffect(() => {
    if (selectedKey) uiMemory.lastProjectKey = selectedKey;
  }, [selectedKey]);

  const refreshAll = useCallback(async (): Promise<void> => {
    await loadList();
    if (selectedKey) await loadDetail(selectedKey);
    props.onOverviewChanged?.();
  }, [loadList, loadDetail, selectedKey, props.onOverviewChanged]);

  const projectOptions: ProjectSwitcherOption[] = useMemo(
    () =>
      projects.map((p) => ({
        value: p.key,
        label: p.name,
        hint: `${STATUS_ZH[p.status]?.label ?? p.status} · ${p.streamCount} 条工作线`,
      })),
    [projects],
  );

  const project = detail?.project ?? null;
  const memberships: readonly ProjectMembershipDto[] = roster?.memberships ?? detail?.memberships ?? [];
  const goalProposals = roster?.goalProposals ?? detail?.goalProposals ?? [];
  const pendingGoalProposals = goalProposals.filter((g) => g.status === "proposed");
  const openTickets = (detail?.questionTickets ?? []).filter(
    (t) => t.status === "awaiting_human" || t.status === "escalated_to_pm" || t.status === "routed_to_leader",
  );
  // v3.1 KR governance: lifecycle is the ONLY progress vocabulary.
  const projectKeyResults = detail?.keyResults ?? [];
  const krCounts = formalKrCounts(projectKeyResults);
  const krDeliveries = detail?.krDeliveries ?? [];
  // Owner-deleted (retired) KRs stay in storage/audit but leave the live list and totals.
  const formalKrs = visibleFormalKrs(projectKeyResults);
  const legacyKrs = projectKeyResults.filter((kr) => kr.lifecycle === "legacy_unreviewed");
  // Proposed KR definitions are handled inline below; the count still comes from summarizeOwnerAttention.
  const proposedKrs = pendingProposalList(detail?.krProposals);
  // 「需要你处理」 includes every Owner action on this page: tickets, goal drafts, proposed
  // KR proposals AND legacy KR rows waiting for Owner re-review (never counted as formal).
  // The legacy fallback for older hosts without `detail.krProposals` lives in the pure helper.
  const attention = summarizeOwnerAttention({
    tickets: detail?.questionTickets,
    goalProposals,
    krProposals: detail?.krProposals,
    keyResults: projectKeyResults,
  });
  const pendingKrProposals = attention.pendingKrProposals;
  const ownerAttentionTotal = attention.total;
  const attentionBreakdown = `必答 ${attention.openTickets} · 目标草案 ${attention.pendingGoalProposals} · 成果提案 ${attention.pendingKrProposals} · 旧版待确认 ${attention.pendingLegacyKrs}`;

  const activeStreams = (detail?.streams ?? []).filter((s) => s.status === "active");
  const overallProgress = project?.progress;
  const overallPct =
    overallProgress && overallProgress.fraction !== null ? Math.round(overallProgress.fraction * 100) : null;
  const activePresenceCount = (detail?.presence ?? []).filter((x) => x.status === "active").length;
  const goalText = extractGoalHeadline(
    detail?.goalDoc?.content,
    "尚未设定项目目标",
  );
  const krProjectKey = detail?.project.key ?? selectedKey;

  /** 「需要你处理」KR rows jump to the inline KR section (never the 成果区目录 drawer). */
  const revealKrSection = useCallback((): void => {
    setView("results");
    setKrExpanded(true);
    window.requestAnimationFrame(() => {
      krSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }, []);

  /** One serialized inline KR action: busy guard, error banner, success notice, then full refresh. */
  async function runKrAction<T>(
    key: string,
    call: () => Promise<FetchResult<T>>,
    done: (data: T) => string,
  ): Promise<void> {
    if (krBusyRef.current) return;
    krBusyRef.current = key;
    setKrBusy(key);
    try {
      const res = await call();
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setKrConfirm(null);
      setNotice(done(res.data));
      await refreshAll();
    } catch (err) {
      setError({ code: "KR_ACTION_FAILED", message: err instanceof Error ? err.message : String(err) });
    } finally {
      krBusyRef.current = null;
      setKrBusy(null);
    }
  }

  const handleApproveProposal = (p: KrProposalDto): void => {
    void runKrAction(
      `proposal-approve:${p.proposalId}`,
      () => approveKrProposal(krProjectKey, p.proposalId),
      (data) => `已认可「${data.keyResult.title}」`,
    );
  };

  const handleRejectProposal = (p: KrProposalDto): void => {
    void runKrAction(
      `proposal-reject:${p.proposalId}`,
      () => rejectKrProposal(krProjectKey, p.proposalId, { note: PROPOSAL_REJECT_NOTE }),
      () => `已拒绝提案「${p.title}」`,
    );
  };

  const handleAdoptLegacy = (kr: ProjectKeyResultDto): void => {
    void runKrAction(
      `legacy-adopt:${kr.krId}`,
      () => adoptLegacyKr(krProjectKey, kr.krId, buildLegacyAdoptPayload(kr)),
      (data) => `已确认生效：「${data.keyResult.title}」`,
    );
  };

  const handleRetireKr = (kr: ProjectKeyResultDto): void => {
    void runKrAction(
      `kr-retire:${kr.krId}`,
      () => retireKr(krProjectKey, kr.krId, { note: KR_RETIRE_NOTE }),
      (data) => `已删除关键成果「${data.title}」`,
    );
  };

  const handleReopenKr = (kr: ProjectKeyResultDto): void => {
    void runKrAction(
      `kr-reopen:${kr.krId}`,
      () => reopenKr(krProjectKey, kr.krId, { note: `owner_reopened_from_${kr.lifecycle}` }),
      (data) => `已重新开启「${data.title}」`,
    );
  };

  const handleAcceptDelivery = (kr: ProjectKeyResultDto, delivery: KrDeliveryDto): void => {
    void runKrAction(
      `delivery-accept:${delivery.deliveryId}`,
      () => acceptKrDelivery(krProjectKey, kr.krId, delivery.deliveryId),
      (data) => data.achieved
        ? `已验收通过「${data.keyResult.title}」，关键成果已达成`
        : `已验收通过，「${data.keyResult.title}」还需提交其他交付物`,
    );
  };

  const handleRejectDelivery = (kr: ProjectKeyResultDto, delivery: KrDeliveryDto): void => {
    void runKrAction(
      `delivery-reject:${delivery.deliveryId}`,
      () => rejectKrDelivery(krProjectKey, kr.krId, delivery.deliveryId, { note: KR_DELIVERY_REJECT_NOTE }),
      (data) => `已退回交付，「${data.keyResult.title}」待返工`,
    );
  };

  const projectReady = !!project && !!detail && project.key === selectedKey;
  const tabs = [
    ["streams","工作线 / Workstream", detail?.streams.length ?? 0,"branch"],
    ["results","关键成果 / KeyResult",krCounts.formal,"target"],
  ] as const;
  const feedback = <>
    {error && <ErrorBanner {...error} inline={!projectReady && !drawerOpen} retryLabel="重新读取" onDismiss={() => setError(null)} onRetry={() => void refreshAll()} />}
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
  </>;
  return (
    <div className="sf-page sf-project">
      <style>{projectStyles}</style>
      <Seascape zone="warroom" title={projectOptions.length ?
        <ProjectSwitcher ariaLabel="切换项目" value={selectedKey} options={projectOptions} onChange={setSelectedKey}
          onCreate={() => openDrawer("create")} placeholder="选择项目"/> : loading ? "正在读取项目…" : "项目跟进"}
        subtitle={projectReady && <>
          <StatusDot tone={STATUS_ZH[project.status]?.tone ?? "neutral"}/>
          {STATUS_ZH[project.status]?.label ?? project.status}
          <span className="sf-proj-divider" />{activeStreams.length} 条工作线活跃
          <span className="sf-proj-divider" />{activePresenceCount} 个活跃会话
          <span className="sf-proj-divider" title={attentionBreakdown}/>{ownerAttentionTotal} 项待你处理
        </>}
        actions={<>
          {projectReady && <>
            <button className="sf-btn sf-btn-sm sf-btn-primary" type="button" onClick={()=>openDrawer("goal")}><Glyph name="prefs" size={14}/>目标文档</button>
            <button data-sf-cap="proj.library.open" className="sf-btn sf-btn-sm" type="button" onClick={() => setLibrary({ projectKey: project.key })}>
              <Glyph name="folder" size={14}/>项目资料{detail.libraryPending ? <span title="有新资料待确认" className="sf-mono">{detail.libraryPending}</span> : null}
            </button>
            <button data-sf-cap="proj.session.attribution" className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("sessions")}
              title="管理项目会话">
              <Glyph name="link" size={14}/>会话归属
            </button>
            <button className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("roster")}><Glyph name="users" size={14}/>花名册 {memberships.filter(m=>m.status==="active").length}</button>
            <button className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("settings")}><Glyph name="settings" size={14}/>项目设置</button>
          </>}
          {projectOptions.length === 0 && (
            <button data-sf-cap="proj.create" className="sf-btn sf-btn-sm" type="button" onClick={()=>openDrawer("create")}><Glyph name="plus" size={14}/>新建项目</button>
          )}
        </>} />
      {!drawerOpen && feedback}
      {projectReady && props.isActive !== false && library?.projectKey === project.key && (
        <ProjectLibrary key={project.projectId} projectId={project.projectId} projectName={project.name}
          onCredential={props.onCredential} itemId={library.itemId} openSession={props.openSession} onClose={() => setLibrary(null)} />
      )}
      {!projectReady && !error && (loading || selectedKey ?
        <div className="sf-logempty" role="status">正在同步项目与会话…</div> :
        <div className="sf-glass sf-logempty"><Glyph name="projects" size={32}/><strong>还没有项目</strong>创建项目以管理会话与工作线。<button className="sf-btn sf-btn-primary" onClick={()=>openDrawer("create")}>新建项目</button></div>)}
      {projectReady && (
        <div ref={projBodyRef} className="sf-proj-body" data-chat-focus={chatFocus ? "true" : undefined}>
          <div className="sf-proj-left" aria-hidden={chatFocus ? true : undefined}>
            <section className="sf-glass sf-goal">
              <div className="sf-gauge" aria-label={overallProgress?.label}>
                <svg viewBox="0 0 100 100" fill="none" aria-hidden="true">
                  <circle cx="50" cy="50" r="46" stroke="var(--sf-border-strong)" strokeWidth="4" strokeDasharray="1 4.78" />
                  <circle cx="50" cy="50" r="38" stroke="var(--sf-border)" strokeWidth="7" />
                  <circle cx="50" cy="50" r="38" stroke="var(--sf-zone-accent)" strokeWidth="7" pathLength="100"
                    strokeDasharray={`${Math.min(100,overallPct ?? 0)} 100`} transform="rotate(-90 50 50)" />
                </svg>
                <strong>{overallPct === null ? "—" : <>{overallPct}<small>%</small></>}</strong>
              </div>
              <div className="sf-goaltext">
                <div><strong>项目目标 / Objective</strong><span className="sf-mono">{shortProjectCoord(project.projectId)}</span></div>
                <button type="button" title={goalText} onClick={()=>openDrawer("goal")}>{goalText}<Glyph name="go" size={13}/></button>
                <div className="sf-counts">
                  <span>完成 <b>{overallProgress?.doneLeaves ?? 0} / {overallProgress?.totalLeaves ?? 0}</b></span>
                  <span>进行中 <b>{overallProgress?.activeLeaves ?? 0}</b></span>
                  <span>阻塞 <b>{overallProgress?.blockedLeaves ?? 0}</b></span>
                </div>
                <ElectronicTrack4 done={overallProgress?.doneLeaves ?? 0} active={overallProgress?.activeLeaves ?? 0}
                  blocked={overallProgress?.blockedLeaves ?? 0} total={overallProgress?.totalLeaves ?? 0} height={4} label="项目目标进度" />
              </div>
            </section>
            <section className="sf-glass sf-log">
              <div className="sf-tabs" role="group" aria-label="项目跟进视图">
                {tabs.map(([id,label,count,icon])=><button key={id} type="button" className="sf-tab"
                  aria-pressed={view===id} data-current={view===id} onClick={()=>setView(id)}>
                  <Glyph name={icon}/>{label}<small>{count}</small>
                </button>)}
                {view === "streams" && <div className="sf-stream-actions">
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("streams")}>
                    <Glyph name={detail.streams.length ? "settings" : "plus"} size={14}/>
                    {detail.streams.length ? "管理工作线" : "新建工作线"}
                  </button>
                </div>}
              </div>
              <section hidden={view !== "streams"} aria-label="工作线与会话">
                <SessionLog key={project.key} detail={detail} bots={bots} memberships={memberships} manage={() => openDrawer("sessions")}
                  openSession={props.openSession} />
              </section>

            {/* Key Results (inline Owner governance: approve/reject proposals, adopt/retire legacy, accept/reject/retire/reopen formal KRs) */}
            <section ref={krSectionRef} hidden={view!=="results"} aria-label="关键成果与交付验收" style={{ scrollMarginTop: 12 }}>
              <div className="sf-tech-head" style={{ borderBottom: krExpanded ? "1px solid var(--sf-hairline)" : "none" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="sf-btn sf-btn-ghost sf-btn-sm"
                    style={{ padding: "1px 5px" }}
                    onClick={() => setKrExpanded((v) => !v)}
                    aria-expanded={krExpanded}
                    aria-label={krExpanded ? "收起关键成果" : "展开关键成果"}
                  >
                    {krExpanded ? "▾" : "▸"}
                  </button>

                  <strong style={{ fontSize: 13, fontWeight: 700 }}>关键成果 / KeyResult</strong>
                  <CoordTag title="仅统计已验收通过的关键成果">
                    {`关键成果 ${krCounts.formal} · 已达成 ${krCounts.achieved}`}
                  </CoordTag>
                  <CoordTag title="认可后生效">
                    {`待认可提案 ${pendingKrProposals}`}
                  </CoordTag>
                  {krCounts.legacy > 0 && (
                    <CoordTag title="旧版自动生成，确认后计入进度">
                      {`旧版待确认 ${krCounts.legacy}`}
                    </CoordTag>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <KrProposeButton projectKey={krProjectKey} onChanged={refreshAll} />
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("krs")}>
                    <Glyph name="folder" size={14}/>
                    成果区目录
                  </button>
                </div>
              </div>

              {krExpanded && (
                <div style={{ padding: "4px 13px 8px" }}>
                  {formalKrs.length === 0 && legacyKrs.length === 0 && proposedKrs.length === 0 ? (
                    <div style={{ padding: "10px 0", fontSize: 13, color: "var(--sf-ink-3)", lineHeight: 1.6 }}>
                      暂无关键成果。
                    </div>
                  ) : (
                    <>
                      {proposedKrs.length > 0 && (
                        <div style={{ margin: "6px 0 2px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 4 }}>
                            <Badge tone="accent">待认可</Badge>
                            <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                              {`${proposedKrs.length} 条关键成果提案，认可后生效`}
                            </span>
                          </div>
                          {proposedKrs.map((p) => {
                            const approveKey = `proposal-approve:${p.proposalId}`;
                            const rejectKey = `proposal-reject:${p.proposalId}`;
                            return (
                              <div
                                key={p.proposalId}
                                className="sf-well"
                                style={{ padding: "8px 10px", margin: "5px 0", display: "flex", flexDirection: "column", gap: 6 }}
                              >
                                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                                  <div style={{ minWidth: 0, flex: "1 1 180px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                      <Badge tone="warn">{krProposalKindLabel(p.kind)}</Badge>
                                      <strong style={{ fontSize: 13, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>{p.title}</strong>
                                    </div>
                                    <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", marginTop: 2 }}>
                                      {p.streamName ? `${p.streamName} · ` : ""}
                                      {p.ownerBotName ?? "未指派负责人"}
                                      {p.dueAt ? ` · 截止 ${formatKrTime(p.dueAt)}` : ""}
                                    </div>
                                  </div>
                                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                    <button data-sf-cap="kr.approve"
                                      type="button"
                                      className="sf-btn sf-btn-primary sf-btn-sm"
                                      disabled={krBusy !== null}
                                      onClick={() => handleApproveProposal(p)}
                                    >
                                      <BusyLabel busy={krBusy === approveKey} pending="认可中…">认可</BusyLabel>
                                    </button>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-sm"
                                      disabled={krBusy !== null}
                                      onClick={() => handleRejectProposal(p)}
                                    >
                                      <BusyLabel busy={krBusy === rejectKey} pending="拒绝中…">拒绝</BusyLabel>
                                    </button>
                                  </div>
                                </div>
                                <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)", lineHeight: 1.65, display: "grid", gap: 2 }}>
                                  <div><b>交付什么：</b>{p.deliverable}</div>
                                  <div><b>最终看到什么：</b>{p.visibleOutcome}</div>
                                  <div><b>验收标准：</b>{p.acceptance}</div>
                                  <div><b>证据要求：</b>{krRequiredKindsLabel(p.requiredKinds)}</div>
                                  {p.openQuestions.length > 0 && (
                                    <div style={{ color: "var(--sf-warn)" }}><b>待确认：</b>{p.openQuestions.join("；")}</div>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {formalKrs.map((kr, index) => {
                        const meta = krLifecycleMeta(kr.lifecycle);
                        const latest = latestKrDelivery(krDeliveries, kr.krId);
                        const pendingDeliveries = submittedDeliveries(krDeliveries, kr.krId);
                        const retireKey = `kr-retire:${kr.krId}`;
                        const reopenKey = `kr-reopen:${kr.krId}`;
                        return (
                          <div
                            key={kr.krId}
                            className="sf-kr-row"
                            style={{
                              padding: "8px 0",
                              borderTop: krRowBorderTop(index),
                              display: "flex",
                              flexDirection: "column",
                              gap: 6,
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                              <div style={{ minWidth: 0, flex: "1 1 180px" }}>
                                <div style={{ fontSize: 13, fontWeight: 500, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                                  {kr.title}
                                </div>
                                <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)", marginTop: 2 }}>
                                  {kr.streamName ? `${kr.streamName} · ` : ""}
                                  {kr.ownerBotName ?? "未指派"}
                                  {kr.dueAt ? ` · 截止 ${formatKrTime(kr.dueAt)}` : ""}
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 5 }}>
                                  <span title={meta.hint}><Badge tone={meta.tone}>{meta.label}</Badge></span>
                                  <Badge tone="neutral">{`有效交付 ${kr.validDeliveryCount}`}</Badge>
                                  {latest ? (
                                    <span title={`最新交付：${krKindLabel(latest.kind)} · ${formatKrTime(latest.createdAt)}`}>
                                      <Badge tone={krDeliveryLifecycleTone(latest.lifecycle)}>
                                        {`最新交付 · ${KR_DELIVERY_LIFECYCLE_LABEL[latest.lifecycle] ?? latest.lifecycle}`}
                                      </Badge>
                                    </span>
                                  ) : (
                                    <Badge tone="neutral">暂无交付</Badge>
                                  )}
                                </div>
                              </div>
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                                <KrReviseButton projectKey={krProjectKey} kr={kr} onChanged={refreshAll} />
                                <KrSubmitDeliveryButton projectKey={krProjectKey} kr={kr} onChanged={refreshAll} />
                                {krCanReopen(kr.lifecycle) && (krConfirm === reopenKey ? (
                                  <>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-primary sf-btn-sm"
                                      disabled={krBusy !== null}
                                      onClick={() => handleReopenKr(kr)}
                                    >
                                      <BusyLabel busy={krBusy === reopenKey} pending="开启中…">确认重新开启</BusyLabel>
                                    </button>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-sm"
                                      disabled={krBusy === reopenKey}
                                      onClick={() => setKrConfirm(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-sm"
                                    disabled={krBusy !== null}
                                    onClick={() => setKrConfirm(reopenKey)}
                                  >
                                    重新开启
                                  </button>
                                ))}
                                {krCanRetire(kr.lifecycle) && (krConfirm === retireKey ? (
                                  <>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-danger sf-btn-sm"
                                      disabled={krBusy !== null}
                                      onClick={() => handleRetireKr(kr)}
                                    >
                                      <BusyLabel busy={krBusy === retireKey} pending="删除中…">确认删除</BusyLabel>
                                    </button>
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-sm"
                                      disabled={krBusy === retireKey}
                                      onClick={() => setKrConfirm(null)}
                                    >
                                      取消
                                    </button>
                                  </>
                                ) : (
                                  <button data-sf-cap="kr.retire"
                                    type="button"
                                    className="sf-btn sf-btn-sm"
                                    disabled={krBusy !== null}
                                    onClick={() => setKrConfirm(retireKey)}
                                  >
                                    删除
                                  </button>
                                ))}
                              </div>
                            </div>

                            {pendingDeliveries.length > 0 && (
                              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                                {pendingDeliveries.map((d) => {
                                  const blockReason = krDeliveryAcceptBlock(d, kr.lifecycle);
                                  const acceptKey = `delivery-accept:${d.deliveryId}`;
                                  const rejectKey = `delivery-reject:${d.deliveryId}`;
                                  const target = krDeliveryTarget(d);
                                  const invalidReason = d.validationStatus !== "valid" ? krValidationReason(d.validation) : "";
                                  return (
                                    <div
                                      key={d.deliveryId}
                                      className="sf-well"
                                      style={{
                                        padding: "6px 8px",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: 8,
                                        flexWrap: "wrap",
                                      }}
                                    >
                                      <div style={{ minWidth: 0, flex: "1 1 220px", fontSize: 12.5, color: "var(--sf-ink-2)", lineHeight: 1.55 }}>
                                        <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                                          <Badge tone={d.validationStatus === "valid" ? "warn" : "danger"}>待验收交付</Badge>
                                          <span>{`${krKindLabel(d.kind)} · ${formatKrTime(d.createdAt)}`}</span>
                                        </div>
                                        <div title={target} style={{ overflowWrap: "anywhere", marginTop: 2 }}>{target}</div>
                                        {d.validationStatus !== "valid" && (
                                          <div style={{ color: "var(--sf-warn)" }}>
                                            {`校验未通过，不可验收${invalidReason ? `：${invalidReason}` : ""}`}
                                          </div>
                                        )}
                                        {d.validationStatus === "valid" && blockReason && (
                                          <div style={{ color: "var(--sf-ink-3)" }}>{blockReason}</div>
                                        )}
                                      </div>
                                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                        <button
                                          type="button"
                                          className="sf-btn sf-btn-primary sf-btn-sm"
                                          disabled={krBusy !== null || blockReason !== null}
                                          title={blockReason ?? "验收通过此交付"}
                                          onClick={() => handleAcceptDelivery(kr, d)}
                                        >
                                          <BusyLabel busy={krBusy === acceptKey} pending="验收中…">验收通过</BusyLabel>
                                        </button>
                                        <button
                                          type="button"
                                          className="sf-btn sf-btn-sm"
                                          disabled={krBusy !== null}
                                          onClick={() => handleRejectDelivery(kr, d)}
                                        >
                                          <BusyLabel busy={krBusy === rejectKey} pending="退回中…">退回</BusyLabel>
                                        </button>
                                        <KrDeliveryWithdrawButton projectKey={krProjectKey} krId={kr.krId} deliveryId={d.deliveryId} onChanged={refreshAll} />
                                        <KrDeliveryReverifyButton projectKey={krProjectKey} krId={kr.krId} deliveryId={d.deliveryId} onChanged={refreshAll} />
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}

                      {legacyKrs.length > 0 && (
                        <div style={{ marginTop: 8, paddingTop: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 2 }}>
                            <Badge tone="warn">旧版待确认</Badge>
                            <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                              {`${legacyKrs.length} 项旧版关键成果待确认`}
                            </span>
                          </div>
                          {legacyKrs.map((kr, index) => {
                            const adoptKey = `legacy-adopt:${kr.krId}`;
                            const retireKey = `kr-retire:${kr.krId}`;
                            return (
                              <div
                                key={kr.krId}
                                className="sf-kr-row"
                                style={{
                                  padding: "7px 0",
                                  borderTop: krRowBorderTop(index),
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: 10,
                                  flexWrap: "wrap",
                                }}
                              >
                                <div style={{ minWidth: 0, flex: "1 1 180px" }}>
                                  <div style={{ fontSize: 13, fontWeight: 500, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                                    {kr.title}
                                  </div>
                                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                                    {kr.streamName ? `${kr.streamName} · ` : ""}
                                    {kr.ownerBotName ?? "未指派"}
                                  </div>
                                </div>
                                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                                  <button
                                    type="button"
                                    className="sf-btn sf-btn-primary sf-btn-sm"
                                    disabled={krBusy !== null}
                                    onClick={() => handleAdoptLegacy(kr)}
                                  >
                                    <BusyLabel busy={krBusy === adoptKey} pending="确认中…">确认生效</BusyLabel>
                                  </button>
                                  {krConfirm === retireKey ? (
                                    <>
                                      <button
                                        type="button"
                                        className="sf-btn sf-btn-danger sf-btn-sm"
                                        disabled={krBusy !== null}
                                        onClick={() => handleRetireKr(kr)}
                                      >
                                        <BusyLabel busy={krBusy === retireKey} pending="删除中…">确认删除</BusyLabel>
                                      </button>
                                      <button
                                        type="button"
                                        className="sf-btn sf-btn-sm"
                                        disabled={krBusy === retireKey}
                                        onClick={() => setKrConfirm(null)}
                                      >
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="sf-btn sf-btn-sm"
                                        disabled={krBusy !== null}
                                        onClick={() => setKrConfirm(retireKey)}
                                      >
                                      删除
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
            </section>

            {/* Attention Required (compact actionable rows, shown below the Workstream / KeyResult panel) */}
            {ownerAttentionTotal > 0 && (
              <section className="sf-glass" style={{ overflow: "hidden" }}>
                <div className="sf-tech-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <StatusDot tone="danger" />

                    <strong style={{ fontSize: 13, fontWeight: 700 }}>需要你处理</strong>
                    <CoordTag tone="accent">{`${ownerAttentionTotal} 项`}</CoordTag>
                  </div>
                  <button type="button" className="sf-btn sf-btn-sm" aria-expanded={attentionOpen} onClick={()=>setAttentionOpen(v=>!v)}>{attentionOpen?"全部收起":"展开"}</button>
                </div>

                <div hidden={!attentionOpen}><div style={{ padding: "8px 11px", display: "flex", flexDirection: "column", gap: 5 }}>
                  {attention.pendingKrProposals > 0 && (
                    <div className="sf-alert-strip" data-tone="warn" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <Badge tone="warn">成果提案</Badge>
                        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                          {`${attention.pendingKrProposals} 条关键成果提案待认可`}
                        </span>
                      </div>
                      <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={revealKrSection}>
                        查看关键成果
                      </button>
                    </div>
                  )}
                  {attention.pendingLegacyKrs > 0 && (
                    <div className="sf-alert-strip" data-tone="warn" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <Badge tone="warn">旧版待确认</Badge>
                        <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                          {`${attention.pendingLegacyKrs} 项旧版关键成果待确认，确认后计入进度`}
                        </span>
                      </div>
                      <button type="button" className="sf-btn sf-btn-sm" onClick={revealKrSection}>
                        查看并处理
                      </button>
                    </div>
                  )}
                  {pendingGoalProposals.map((gp) => {
                    const key = `gp:${gp.proposalId}`;
                    const open = expandedAttentionId === key;
                    return (
                      <div key={gp.proposalId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="sf-alert-strip" data-tone="warn" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <Badge tone="warn">总目标草案</Badge>
                            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                              {gp.title}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="sf-btn sf-btn-sm"
                            onClick={() => setExpandedAttentionId(open ? null : key)}
                          >
                            {open ? "收起" : "审阅提案"}
                          </button>
                        </div>
                        {open && (
                          <GoalProposalBanner
                            projectKey={project.key}
                            proposals={[gp]}
                            currentGoalContent={detail.goalDoc?.content}
                            onChanged={async () => {
                              setExpandedAttentionId(null);
                              await refreshAll();
                            }}
                            onError={setError}
                            onNotice={setNotice}
                          />
                        )}
                      </div>
                    );
                  })}

                  {openTickets.map((ticket) => {
                    const key = `tk:${ticket.ticketId}`;
                    const open = expandedAttentionId === key;
                    const headline = ticket.questions[0]?.question ?? "待答复的问题";
                    return (
                      <div key={ticket.ticketId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="sf-alert-strip" data-tone="danger" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <Badge tone="danger">必答</Badge>
                            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)", overflowWrap: "anywhere" }}>
                              {headline}
                            </span>
                          </div>
                          <button
                            type="button"
                            className={`sf-btn sf-btn-sm ${open ? "" : "sf-btn-primary"}`}
                            onClick={() => setExpandedAttentionId(open ? null : key)}
                          >
                            {open ? "收起" : "立即答复"}
                          </button>
                        </div>
                        {open && (
                          <QuestionTicketCard
                            ticket={ticket}
                            onAnswered={async () => {
                              setExpandedAttentionId(null);
                              await refreshAll();
                            }}
                            onError={setError}
                          />
                        )}
                      </div>
                    );
                  })}

                </div></div>
              </section>
            )}

            {/* 1b. Patrol reminders & Owner follow-up workbench: replaces the old passive advisory list. */}
            <PatrolFollowupsPanel
              projectKey={project.key}
              onNotice={setNotice}
              onError={setError}
              onChanged={async () => {
                await refreshAll();
              }}
              pollMs={props.isActive === false ? 0 : 4000}
            />

          </div>

          {/* RIGHT: Live Steering Console (Full-Height Liquid Glass Command Deck) */}
          <div className="sf-proj-right">
            <SteeringConsole
              key={project.key}
              projectKey={project.key}
              projectId={project.projectId}
              rooms={detail.rooms}
              selectedRoomId={selectedRoomId}
              onSelectRoom={(roomId) => {
                if (selectedKey === selectedProjectRef.current && selectRoom(roomId)) void loadRoomMessages(roomId);
              }}
              steeringRoomId={detail.steeringRoom?.roomId ?? null}
              bots={bots}
              memberships={memberships}
              streams={detail.streams}
              messages={messages}
              onMessagesChanged={async () => {
                if (selectedRoomId) await loadRoomMessages(selectedRoomId);
              }}
              onProjectChanged={refreshAll}
              openSession={props.openSession}
              focus={chatFocus}
              onToggleFocus={toggleChatFocus}
              onError={setError}
              onNotice={setNotice}
            />
          </div>
        </div>
      )}
      {/* Unified Right-Docked Liquid Glass Management Drawer */}
      <ProjectManageDrawer
        key={selectedKey}
        feedback={feedback}
        open={drawerOpen}
        tab={drawerTab}
        onTabChange={changeDrawerTab}
        onClose={() => setDrawerOpen(false)}
        detail={detail}
        memberships={memberships}
        bots={bots}
        projects={projects}
        unassigned={unassigned}
        openSession={props.openSession}
        onRefresh={refreshAll}
        onSelectProject={setSelectedKey}
        onError={setError}
        onNotice={setNotice}
      />
    </div>
  );
}
