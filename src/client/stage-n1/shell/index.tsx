import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { ackPendingDeepLink, onSfNavigateEvent, peekDeepLinkQueue, type SfNavTarget } from "../../platform/navigator.ts";
import { hasOpenModalOverlay, useOverlayStack } from "../../platform/overlay-manager.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../../platform/surface-styles.ts";
import { SurfaceScopeContext, type SfZone } from "../../platform/surface-scope.tsx";
import { StudioContext } from "../../atelier/studioContext.ts";
import { SuperfishBrandMark } from "../../components/Icons.tsx";
import { Feedback, FeedbackLayer, WorkspaceView } from "../../components/Feedback.tsx";
import { tokensToCssVars } from "../../theme.ts";
import { usePalette } from "./Appearance.tsx";
import { shellStyles } from "./shellStyles.ts";
import { StarEntry } from "./StarEntry.tsx";
import { FiveShellSettingsPage } from "./ShellFiveBridge.tsx";
import { OnboardingGuideEntry } from "../../onboarding/OnboardingGuideEntry.tsx";
import { IngestProgressCard } from "../../onboarding/IngestProgressCard.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { GlobalSearchDialog, useGlobalSearchHotkey } from "../../components/global-search/index.ts";
import { FieldSpacePage, type FieldNavTarget } from "../../field/index.ts";
import { WorksPage, type WorksNavTarget } from "../../works/index.ts";
import { MemoryWorkspace, type MemoryNavTarget } from "../../components/memory/index.ts";
import { LivePartnersPage, type LivePartnersPageProps } from "../../components/partners/index.ts";
import { SheHomePage, type HomeNavTarget } from "../../home/index.ts";
import { fetchSuperfish, type SessionDto } from "../../api.ts";
import type { StageN1ShellProps } from "../../../shared/stage-n1-contracts.ts";
import { LeaveGuardRegistry, type LeaveGuardFn } from "./shellLeaveGuard.ts";
import {
  formatPendingBadgeCount,
  pendingBadgeAriaLabel,
  pendingBadgeTitle,
  usePendingResponseSummary,
} from "./pendingResponses.ts";
import { pickDefaultSelfSession } from "./sessionTarget.ts";
import {
  ALL_TABS,
  PROPOSAL_NOT_FOUND_MESSAGE,
  SOUL_TAB_META,
  SOUL_TABS,
  TABLIST_ARIA_OWNS,
  isSoulTabId,
  mapCredentialsDispatch,
  mapPendingResponsesDispatch,
  mapSoulNavTarget,
  type SettingsNavState,
  type SoulNavDispatch,
  type SoulTabId,
} from "./soulNavMapper.ts";
import { OnboardingFirstRunCard } from "../../onboarding/OnboardingFirstRunCard.tsx";

/** Current active top-level tab id inside the shell; consumed by FiveShellSettingsPage for polling gating. */
export const ShellActiveTabContext = createContext<string | null>(null);

type PartnersNavState = NonNullable<LivePartnersPageProps["navTarget"]>;

interface InjectedSettingsProps {
  readonly isActive?: boolean;
  readonly requestedSection?: string | null;
  readonly requestedAnchor?: string | null;
  readonly navSeq?: number;
  readonly onOpenSelfHome?: () => void;
}

const MAIN_TAB_META = SOUL_TAB_META.slice(0, 5);

const PANEL_ZONES: Readonly<Record<SoulTabId, SfZone>> = {
  project: "projects",
  works: "projects",
  knowledge: "library",
  bot: "bots",
  evolution: "evolution",
  settings: "settings",
};

function TabLineIcon(props: { readonly kind: SoulTabId }): ReactElement {
  const common = {
    width: 18,
    height: 18,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    className: "sf-soul-tab-icon",
  };
  switch (props.kind) {
    case "project":
      return <svg {...common}><rect x="3.5" y="4" width="17" height="16" rx="2.5" /><path d="M3.5 9h17M8 9v11" /></svg>;
    case "works":
      return <svg {...common}><rect x="4" y="4" width="12" height="13" rx="2" /><path d="M8 20h10a2 2 0 0 0 2-2V8" /></svg>;
    case "knowledge":
      return <svg {...common}><path d="M12 6.5C10 4.8 6.8 4.5 4 5.5v13c2.8-1 6-.7 8 1 2-1.7 5.2-2 8-1v-13c-2.8-1-6-.7-8 1Z" /><path d="M12 6.5v13" /></svg>;
    case "bot":
      return <svg {...common}><circle cx="9" cy="8" r="3.2" /><path d="M3.5 19.5c.4-3 2.5-4.8 5.5-4.8s5.1 1.8 5.5 4.8" /><circle cx="16.8" cy="9" r="2.4" /><path d="M16 15.2c2.3.1 3.8 1.5 4.3 4" /></svg>;
    case "evolution":
      return <svg {...common}><path d="M3.5 13.5c2.2-4.8 7.2-7.6 12.6-6.8 2.3.3 3.6-1.2 3.9-3.2.9 1.4 1.1 3.1.6 4.8-.8 5.5-4.5 9.7-10.2 9.7-2.8 0-5-1.4-6.9-4.5Z" /><path d="M7 14.5c2.5 1.6 5.8 1.6 8.3-.2" /><circle cx="15.2" cy="10.6" r="0.6" fill="currentColor" /></svg>;
    case "settings":
      return <svg {...common}><path d="M4 7h10M18 7h2M4 12h4M12 12h8M4 17h10M18 17h2" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="16" cy="17" r="2" /></svg>;
  }
}

/** Precisely remove a consumed queue item by passing the queue's original reference to ackPendingDeepLink. */
function ackExactQueueItem(target: SfNavTarget): void {
  const q = peekDeepLinkQueue();
  if (q.includes(target)) {
    ackPendingDeepLink(target);
    return;
  }
  const json = JSON.stringify(target);
  for (let i = q.length - 1; i >= 0; i -= 1) {
    if (JSON.stringify(q[i]) === json) {
      ackPendingDeepLink(q[i]);
      return;
    }
  }
}

function firstToken(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** True when another modal is currently open (overlay stack or any aria-modal dialog in DOM). */
function isModalOpenForIngestGate(): boolean {
  if (hasOpenModalOverlay()) return true;
  return typeof document !== "undefined" && document.querySelector('[aria-modal="true"]') !== null;
}

export function StageN1Shell(props: StageN1ShellProps & { selfHome?: ReactNode }): ReactElement {
  const palette = usePalette();
  const scheme = palette.dark ? "dark" : "light";
  const initialTab: SoulTabId = isSoulTabId(props.initialTab) ? props.initialTab : "project";

  const [active, setActive] = useState<SoulTabId>(initialTab);
  const [visited, setVisited] = useState<ReadonlySet<SoulTabId>>(() => new Set<SoulTabId>([initialTab]));
  const [fieldNav, setFieldNav] = useState<FieldNavTarget | null>(null);
  /**
   * 现场 tab 内的两个真实视图：
   *  - field：FieldSpacePage（现场空间与成果推进）；
   *  - follow：由壳注入的 pages.ProjectPage（项目跟进 / 成果需求第三入口，真实挂载 RequirementForm）。
   * 未注入 ProjectPage 或 projectClient 的环境（单测替身、旧装配）不出现切换条，保持原现场 DOM。
   */
  const [projectSurface, setProjectSurface] = useState<"field" | "follow">("field");
  const [projectFollowVisited, setProjectFollowVisited] = useState(false);
  const [worksNav, setWorksNav] = useState<WorksNavTarget | null>(null);
  const [memoryNav, setMemoryNav] = useState<MemoryNavTarget | null>(null);
  const [partnersNav, setPartnersNav] = useState<PartnersNavState | null>(null);
  const [homeNav, setHomeNav] = useState<HomeNavTarget | null>(null);
  const [settingsNav, setSettingsNav] = useState<SettingsNavState | null>(null);
  const [ingestRunId, setIngestRunId] = useState<string | undefined>(undefined);
  const [pendingIngestRunId, setPendingIngestRunId] = useState<string | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const [shellAlert, setShellAlert] = useState<string | undefined>(undefined);
  const [shellNotice, setShellNotice] = useState<string | undefined>(undefined);

  const overlayStack = useOverlayStack();
  const activeRef = useRef(active);
  activeRef.current = active;
  const ingestRunIdRef = useRef(ingestRunId);
  ingestRunIdRef.current = ingestRunId;
  const seqCounterRef = useRef(0);
  const lastSessionOpenRef = useRef<{ id: string; at: number } | null>(null);
  const sessionReqSeqRef = useRef(0);
  const processedRef = useRef(new WeakSet<object>());
  const proposalSeqRef = useRef<number | null>(null);
  const lastProposalResultRef = useRef<{ seq: number; found: boolean } | null>(null);

  const registryRef = useRef<LeaveGuardRegistry | null>(null);
  if (registryRef.current === null) registryRef.current = new LeaveGuardRegistry();
  const registry = registryRef.current;

  // One shared surface stylesheet in <head>; the shell no longer injects a second
  // copy of controls/feedback or the legacy atelier print overrides into <body>.
  useEffect(() => {
    acquireSurfaceStyles(document);
    return () => { releaseSurfaceStyles(document); };
  }, []);

  /** Stable registerLeaveGuard function references per top-level page (never recreated across renders). */
  const registerGuardFor = useMemo(() => {
    const out = {} as Record<SoulTabId, (guard: LeaveGuardFn) => () => void>;
    for (const id of SOUL_TABS) {
      out[id] = (guard: LeaveGuardFn) => registry.register(id, guard);
    }
    return out;
  }, [registry]);

  const nextSeq = useCallback((): number => {
    seqCounterRef.current += 1;
    return seqCounterRef.current;
  }, []);

  const attemptSwitchTab = useCallback((nextId: SoulTabId, afterSwitch?: () => void, reason?: string): void => {
    const currentId = activeRef.current;
    registry.attemptSwitch(currentId, nextId, reason ?? "切换一级页面", () => {
      activeRef.current = nextId;
      setActive(nextId);
      setVisited((prev) => (prev.has(nextId) ? prev : new Set<SoulTabId>([...prev, nextId])));
      afterSwitch?.();
      try {
        if (typeof window !== "undefined" && window.location && typeof window.history?.replaceState === "function") {
          const url = new URL(window.location.href);
          if (url.searchParams.get("tab") !== nextId) {
            url.searchParams.set("tab", nextId);
            window.history.replaceState(window.history.state, "", url.toString());
          }
        }
      } catch {
        // URL sync is best-effort and never blocks tab switching.
      }
    });
  }, [registry]);

  const handleFieldNavHandled = useCallback((seq: number): void => {
    setFieldNav((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handleWorksNavHandled = useCallback((seq: number): void => {
    setWorksNav((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handleMemoryNavHandled = useCallback((seq: number): void => {
    setMemoryNav((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handlePartnersNavHandled = useCallback((seq: number): void => {
    setPartnersNav((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handleHomeNavHandled = useCallback((seq: number): void => {
    setHomeNav((prev) => (prev && prev.seq === seq ? null : prev));
  }, []);
  const handleProposalNavResult = useCallback((seq: number, found: boolean): void => {
    // Never trigger a second navigation from inside this callback.
    lastProposalResultRef.current = { seq, found };
    props.onProposalNavResult?.(seq, found);
    if (!found && (proposalSeqRef.current === null || proposalSeqRef.current === seq)) {
      setShellNotice(undefined);
      setShellAlert(PROPOSAL_NOT_FOUND_MESSAGE);
    }
  }, [props.onProposalNavResult]);

  /** Host openSession bridge for session deep links and onboarding entry: host sessionId passed straight through. */
  const handleOpenHostSessionSafe = useCallback((hostSessionId: string): void => {
    const id = firstToken(hostSessionId).trim();
    if (!id) {
      setShellNotice(undefined);
      setShellAlert("未能打开该会话：会话标识为空");
      return;
    }
    const openFn = props.openSession;
    const reportFailure = (detail: string): void => {
      const clean = detail.replace(/^未能打开该会话：/, "").trim();
      setShellNotice(undefined);
      setShellAlert(`未能打开该会话：${clean || "会话不存在或已归档"}`);
    };
    try {
      if (!openFn) {
        reportFailure("当前环境不支持打开对话");
        return;
      }
      const out: unknown = openFn(id);
      if (out && typeof out === "object" && "ok" in out && (out as { ok?: unknown }).ok === false) {
        const msg = (out as { message?: unknown }).message;
        reportFailure(typeof msg === "string" && msg.trim() ? msg.trim() : "会话不存在或已归档");
        return;
      }
      if (out && typeof (out as PromiseLike<unknown>).then === "function") {
        Promise.resolve(out).catch((err: unknown) => {
          reportFailure(err instanceof Error && err.message ? err.message : "");
        });
      }
    } catch (err) {
      reportFailure(err instanceof Error && err.message ? err.message : "");
    }
  }, [props.openSession]);
  const handleOpenHostSessionRef = useRef(handleOpenHostSessionSafe);
  handleOpenHostSessionRef.current = handleOpenHostSessionSafe;

  /** Session uid / hostSessionId dual resolver for S1 / S2 / S3 / search; never throws unhandled rejections. */
  const handleOpenAnySession = useCallback((idOrUid: string): void => {
    const id = firstToken(idOrUid).trim();
    if (!id) return;
    const reqSeq = ++sessionReqSeqRef.current;
    void (async () => {
      try {
        if (!props.openSession) throw new Error("当前环境不支持打开对话");
        let hostId = id;
        let matched = false;
        try {
          const res = await fetchSuperfish<readonly SessionDto[]>("/sessions");
          if (res.ok && Array.isArray(res.data)) {
            const found = res.data.find((s) => s && s.sessionId === id) ?? res.data.find((s) => s && s.sessionUid === id);
            if (found && typeof found.sessionId === "string" && found.sessionId.trim() !== "") {
              hostId = found.sessionId;
              matched = true;
            }
          }
        } catch {
          // Session list lookup is best-effort; fall back to opening the raw id directly below.
        }
        if (sessionReqSeqRef.current !== reqSeq) return;
        try {
          await Promise.resolve(props.openSession(hostId));
        } catch (err) {
          throw new Error(matched ? (err instanceof Error && err.message ? err.message : "会话打开失败") : "未能找到该会话，可能已关闭");
        }
      } catch (err) {
        if (sessionReqSeqRef.current !== reqSeq) return;
        const msg = err instanceof Error && err.message ? err.message : "未能找到该会话，可能已关闭";
        // Session-open failure is a persistent error, never a green auto-dismiss status.
        setShellNotice(undefined);
        setShellAlert(msg.includes("未能找到该会话") ? msg : `未能找到该会话，可能已关闭（${msg}）`);
      }
    })();
  }, [props.openSession]);

  /** S5 SheHomePage openSession: rejects on any failure so DailyHome never shows a fake success. */
  const openSessionForShe = useCallback(async (id?: string): Promise<void> => {
    const trimmed = typeof id === "string" ? id.trim() : "";
    try {
      if (!props.openSession) throw new Error("当前环境不支持打开会话");
      let hostId = "";
      const sessRes = await fetchSuperfish<readonly SessionDto[]>("/sessions");
      const sessions = sessRes.ok && Array.isArray(sessRes.data) ? sessRes.data : null;
      if (trimmed) {
        const matched = sessions
          ? (sessions.find((s) => s && s.sessionId === trimmed) ?? sessions.find((s) => s && s.sessionUid === trimmed))
          : undefined;
        hostId = matched && matched.sessionId && matched.sessionId.trim() ? matched.sessionId : trimmed;
      } else {
        if (!sessRes.ok || !sessions) throw new Error("未能读取会话列表，请从左侧会话列表打开超级肥鱼");
        const botsRes = await fetchSuperfish<readonly { botId?: string; isFlagship?: boolean; status?: string }[]>("/bots");
        const flagship = botsRes.ok && Array.isArray(botsRes.data)
          ? botsRes.data.find((b) => b && b.isFlagship === true && b.status === "active")
          : undefined;
        const flagshipBotId = flagship?.botId;
        if (!flagshipBotId) throw new Error("未能自动定位她的会话，请从左侧会话列表打开超级肥鱼");
        // Never default into the newest project-bound session: pick only her unbound
        // daily conversation, and fail honestly when none exists.
        const picked = pickDefaultSelfSession(sessions, flagshipBotId);
        if (!picked) throw new Error("未能自动定位她的会话，请从左侧会话列表打开超级肥鱼");
        hostId = picked;
      }
      await Promise.resolve(props.openSession(hostId));
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : "";
      const message = /[一-鿿]/.test(reason) ? reason : `未能打开会话：${reason || "会话不存在或已关闭"}`;
      // Keep the failure in the persistent alert layer (never tone="ok") and clear any notice.
      setShellNotice(undefined);
      setShellAlert(message);
      throw new Error(message);
    }
  }, [props.openSession]);

  const applyNavDispatch = useCallback((dispatch: SoulNavDispatch): void => {
    const commitState = (): void => {
      if ("fieldNav" in dispatch) setFieldNav(dispatch.fieldNav ?? null);
      // 项目深链（新建项目/成果目标/资料等）永远落回现场视图，不能停在项目页而看不见目标。
      if ("fieldNav" in dispatch && dispatch.fieldNav) setProjectSurface("field");
      if ("worksNav" in dispatch) setWorksNav(dispatch.worksNav ?? null);
      if ("memoryNav" in dispatch) setMemoryNav(dispatch.memoryNav ?? null);
      if ("partnersNav" in dispatch) setPartnersNav(dispatch.partnersNav ?? null);
      if ("homeNav" in dispatch) setHomeNav(dispatch.homeNav ?? null);
      if ("settingsNav" in dispatch) setSettingsNav(dispatch.settingsNav ?? null);
      if (dispatch.alert) {
        setShellNotice(undefined);
        setShellAlert(dispatch.alert);
      } else if (dispatch.notice) {
        setShellAlert(undefined);
        setShellNotice(dispatch.notice);
      }
      if (dispatch.action === "open-ingest" && dispatch.runId !== undefined) {
        const runId = dispatch.runId;
        setShellAlert(undefined);
        if (ingestRunIdRef.current !== undefined) {
          // Ingest dialog already open: update runId in place on the same dialog (never mount a second one).
          setPendingIngestRunId(undefined);
          setShellNotice(undefined);
          setIngestRunId(runId);
        } else if (isModalOpenForIngestGate()) {
          // Another modal is open (page guard dialog, search dialog, etc.): queue without stacking a second modal.
          setPendingIngestRunId(runId);
          setShellNotice("已收到入库任务进度请求，将在当前弹窗关闭后自动打开");
        } else {
          setSearchOpen(false);
          setPendingIngestRunId(undefined);
          setShellNotice(undefined);
          setIngestRunId(runId);
        }
      }
    };
    if (dispatch.tab !== null) {
      attemptSwitchTab(dispatch.tab, commitState, "切换一级页面");
    } else {
      commitState();
    }
  }, [attemptSwitchTab]);

  // Open a queued ingest run only after existing modal overlays close; timers cleaned on open or unmount.
  useEffect(() => {
    if (pendingIngestRunId === undefined || ingestRunId !== undefined) return undefined;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tryOpen = (): boolean => {
      if (stopped) return true;
      if (isModalOpenForIngestGate()) return false;
      const nextRunId = pendingIngestRunId;
      setPendingIngestRunId(undefined);
      setShellNotice(undefined);
      setIngestRunId(nextRunId);
      return true;
    };
    if (tryOpen()) return undefined;
    const poll = (): void => {
      if (stopped) return;
      if (tryOpen()) return;
      timer = setTimeout(poll, 200);
    };
    timer = setTimeout(poll, 200);
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
    // overlayStack subscription triggers immediate re-check when an overlay is pushed/removed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayStack, ingestRunId, pendingIngestRunId]);

  /** Local navigation entry used by all shell-originated callbacks — never re-broadcasts to the global bus. */
  const handleNavigate = useCallback((target: SfNavTarget): void => {
    if (!target || typeof target !== "object") return;
    const seq = nextSeq();
    if (target.type === "session") {
      const sessionId = firstToken(target.sessionId).trim();
      if (!sessionId) {
        setShellNotice(undefined);
        setShellAlert("未能打开该会话：会话标识为空");
        return;
      }
      const now = Date.now();
      const last = lastSessionOpenRef.current;
      if (last && last.id === sessionId && now - last.at < 500) return;
      lastSessionOpenRef.current = { id: sessionId, at: now };
      handleOpenHostSessionRef.current(sessionId);
      return;
    }
    const dispatch = mapSoulNavTarget(target, seq);
    if (target.type === "proposal" && dispatch.homeNav) {
      proposalSeqRef.current = seq;
      lastProposalResultRef.current = null;
    }
    applyNavDispatch(dispatch);
  }, [applyNavDispatch, nextSeq]);

  const handleNavigateRef = useRef(handleNavigate);
  handleNavigateRef.current = handleNavigate;

  // Single-channel deep-link consumption: subscribe onSfNavigateEvent ONLY (no window listener, no
  // subscribeDeepLinkQueue, no navInstance.onNavigate). Subscribe first, then drain pre-mount queue once.
  useEffect(() => {
    const consume = (t: SfNavTarget): void => {
      if (!t || typeof t !== "object") return;
      // A fresh queue entry for this reference means a real new enqueue (navigate called again);
      // a bare repeated broadcast with no new queue item is a duplicate fan-out and is skipped.
      // Always ack first so reusing a stable SfNavTarget object never strands queue items.
      const hasFreshQueueItem = peekDeepLinkQueue().includes(t);
      ackExactQueueItem(t);
      if (t.type !== "session" && !hasFreshQueueItem && processedRef.current.has(t)) return;
      processedRef.current.add(t);
      handleNavigateRef.current(t);
    };
    const off = onSfNavigateEvent(consume);
    for (const queued of [...peekDeepLinkQueue()]) {
      consume(queued);
    }
    return off;
  }, []);

  const openGlobalSearch = useCallback((): void => {
    setPendingIngestRunId(undefined);
    setIngestRunId(undefined);
    setSearchOpen(true);
  }, []);
  useGlobalSearchHotkey(openGlobalSearch, true);

  const handleOpenCorpusSearch = useCallback((query: string): void => {
    const seq = nextSeq();
    attemptSwitchTab("knowledge", () => {
      setMemoryNav({ lens: "corpus", query, seq });
    }, "打开语料检索");
  }, [attemptSwitchTab, nextSeq]);

  /** Field「打开密码与凭证」→ 「记忆」→「密码与凭证」: same guarded dispatcher, fresh seq each call. */
  const handleOpenCredentials = useCallback((): void => {
    applyNavDispatch(mapCredentialsDispatch(nextSeq()));
  }, [applyNavDispatch, nextSeq]);

  const pendingResponses = usePendingResponseSummary(true);
  const pendingRefresh = pendingResponses.refresh;
  const pendingActiveRef = useRef(active);
  useEffect(() => {
    if (pendingActiveRef.current === active) return;
    pendingActiveRef.current = active;
    // Leaving 「她的进化」 after handling rows should re-read the real queue, not wait 45s.
    void pendingRefresh();
  }, [active, pendingRefresh]);

  const handleOpenPendingResponses = useCallback((): void => {
    applyNavDispatch(mapPendingResponsesDispatch(nextSeq()));
  }, [applyNavDispatch, nextSeq]);

  const handleTabKeyDown = useCallback((event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if (key !== "ArrowRight" && key !== "ArrowLeft" && key !== "Home" && key !== "End") return;
    const currentId = event.currentTarget.getAttribute("data-soul-tab");
    const index = ALL_TABS.indexOf(currentId as SoulTabId);
    if (index < 0) return;
    const ownerDoc = event.currentTarget.ownerDocument ?? document;
    event.preventDefault();
    const nextIndex = key === "Home"
      ? 0
      : key === "End"
        ? ALL_TABS.length - 1
        : key === "ArrowRight"
          ? (index + 1) % ALL_TABS.length
          : (index - 1 + ALL_TABS.length) % ALL_TABS.length;
    const nextId = ALL_TABS[nextIndex]!;
    attemptSwitchTab(nextId, () => {
      ownerDoc.getElementById(`sf-soul-tab-${nextId}`)?.focus();
    }, "切换一级页面");
  }, [attemptSwitchTab]);

  const renderTabButton = (id: SoulTabId, label: string): ReactElement => {
    const tab = (
      <button
        key={id}
        type="button"
        role="tab"
        className={id === "settings" ? "sf-soul-tab sf-soul-tab-settings" : "sf-soul-tab"}
        data-soul-tab={id}
        id={`sf-soul-tab-${id}`}
        aria-selected={active === id}
        tabIndex={active === id ? 0 : -1}
        aria-controls={`sf-soul-panel-${id}`}
        onClick={() => attemptSwitchTab(id)}
        onKeyDown={handleTabKeyDown}
      >
        <TabLineIcon kind={id} />
        <span>{label}</span>
      </button>
    );
    if (id !== "evolution") return tab;
    // Anchored corner badge: a presentation slot keeps the tablist's five tabs exact,
    // the tab keeps its plain accessible name, and the badge is its own real button
    // (never nested inside the tab button, never a sixth tab).
    const count = pendingResponses.count;
    const truncated = pendingResponses.truncated;
    return (
      <div key={id} role="presentation" className="sf-soul-tab-slot" data-soul-tab-slot={id}>
        {tab}
        {count > 0 && (
          <button
            type="button"
            className="sf-soul-evolution-badge"
            data-testid="sf-soul-evolution-badge"
            aria-label={pendingBadgeAriaLabel(count, truncated)}
            title={pendingBadgeTitle(count, truncated)}
            onClick={handleOpenPendingResponses}
          >
            <span aria-hidden="true">{formatPendingBadgeCount(count, truncated)}</span>
          </button>
        )}
      </div>
    );
  };

  const studioValue = useMemo(
    () => ({
      tab: active,
      meet: (botId: string) => {
        handleNavigate({ type: "bot", botId });
      },
    }),
    [active, handleNavigate],
  );

  const renderSettingsContent = (isCurrent: boolean): ReactNode => {
    const goDaily = (): void => { handleNavigate({ type: "home", focus: "chat" }); };
    const node: ReactNode = props.settingsPage ?? <FiveShellSettingsPage isActive={isCurrent} onOpenSelfHome={goDaily} />;
    const injected = isValidElement<InjectedSettingsProps>(node) && typeof node.type !== "string"
      ? cloneElement(node, {
          isActive: isCurrent,
          requestedSection: settingsNav?.section ?? null,
          requestedAnchor: settingsNav?.anchor ?? null,
          navSeq: settingsNav?.seq,
          // The settings banner's wake entry now lands on 日常总控 with chat focus,
          // even when the host passed the legacy egg-opening callback.
          onOpenSelfHome: goDaily,
        })
      : node;
    return (
      <div
        className="sf-root sf-soul-settings-root"
        data-zone="system"
        data-theme={scheme}
        style={{ ...tokensToCssVars(palette, "system"), height: "100%", minHeight: 0, display: "flex", flexDirection: "column" }}
      >
        <FeedbackLayer>
          <WorkspaceView active={isCurrent}>{injected}</WorkspaceView>
        </FeedbackLayer>
      </div>
    );
  };

  const renderPanelInner = (id: SoulTabId): ReactNode => {
    switch (id) {
      case "project":
        {
          const fieldPage = (
            <FieldSpacePage
              isActive={active === "project"}
              navTarget={fieldNav}
              onNavTargetHandled={handleFieldNavHandled}
              openSession={handleOpenAnySession}
              onGoWorks={(artifactId) => {
                if (artifactId && artifactId.trim()) handleNavigate({ type: "artifact", artifactId });
                else attemptSwitchTab("works");
              }}
              onOpenCredentials={handleOpenCredentials}
              onOpenSettings={(section, anchor) => handleNavigate({
                type: "settings",
                section: section ?? "prefs",
                ...(anchor !== undefined ? { anchor } : {}),
              })}
              registerLeaveGuard={registerGuardFor.project}
            />
          );
          const ProjectPage = props.pages?.ProjectPage;
          const projectClient = props.projectClient;
          if (!ProjectPage || !projectClient) return <>{fieldPage}</>;
          const surfaceButton = (selected: boolean) => ({
            minHeight: 30,
            padding: "3px 12px",
            borderRadius: 999,
            border: "1px solid var(--sf-border, currentColor)",
            background: selected ? "var(--sf-accent-soft, var(--sf-zone-soft))" : "transparent",
            color: selected ? "var(--sf-accent)" : "var(--sf-ink-2, currentColor)",
            fontSize: "var(--sf-font-body, 15px)",
            fontWeight: 600,
            cursor: "pointer",
          });
          return (
            <>
              <style>{`.sf-shell-project-pane > .sf-field-root { flex: 1 1 0; height: auto; min-height: 0; }
.sf-shell-project-pane > .pf-root { flex: 1 1 0; height: auto; min-height: 0; min-width: 0; }`}</style>
              <div
                role="group"
                aria-label="项目工作区视图"
                data-testid="sf-project-view-switch"
                style={{
                  display: "flex", alignItems: "center", gap: 8, flex: "none",
                  padding: "6px 14px", borderBottom: "1px solid var(--sf-border, rgba(0,0,0,.08))",
                  background: "var(--sf-surface, transparent)", minHeight: 40, boxSizing: "border-box",
                }}
              >
                <button type="button" aria-pressed={projectSurface === "field"} style={surfaceButton(projectSurface === "field")}
                  onClick={() => setProjectSurface("field")}>现场</button>
                <button type="button" aria-pressed={projectSurface === "follow"} style={surfaceButton(projectSurface === "follow")}
                  onClick={() => { setProjectFollowVisited(true); setProjectSurface("follow"); }}>项目页</button>
                <span style={{ fontSize: "var(--sf-font-body, 15px)", color: "var(--sf-ink-2, currentColor)" }}>项目跟进 · 成果需求与投递回执</span>
              </div>
              <div
                className="sf-shell-project-surface"
                style={{ flex: "1 1 0", minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column" }}
              >
                <div
                  className="sf-shell-project-pane"
                  style={{ display: projectSurface === "field" ? "flex" : "none", flexDirection: "column", flex: "1 1 0", minHeight: 0, minWidth: 0 }}
                >
                  {fieldPage}
                </div>
                {projectFollowVisited ? (
                  <div
                    className="sf-shell-project-pane"
                    data-surface="project-follow"
                    style={{ display: projectSurface === "follow" ? "flex" : "none", flexDirection: "column", flex: "1 1 0", minHeight: 0, minWidth: 0 }}
                  >
                    <ProjectPage client={projectClient} openSession={handleOpenAnySession} />
                  </div>
                ) : null}
              </div>
            </>
          );
        }
      case "works":
        return (
          <WorksPage
            isActive={active === "works"}
            openSession={handleOpenAnySession}
            onGoField={() => attemptSwitchTab("project")}
            onPullToField={({ projectKey, artifactId, versionId }) => handleNavigate({
              type: "project",
              key: projectKey,
              view: "results",
              workId: artifactId,
              ...(versionId !== undefined ? { versionId } : {}),
            })}
            navTarget={worksNav}
            onNavTargetHandled={handleWorksNavHandled}
          />
        );
      case "knowledge":
        return (
          <MemoryWorkspace
            themeMode={palette.dark ? "dark" : "light"}
            isActive={active === "knowledge"}
            openSession={handleOpenAnySession}
            onOpenSettings={(section, anchor) => handleNavigate({
              type: "settings",
              section: section ?? "storage",
              ...(anchor !== undefined
                ? { anchor }
                : section === undefined || section === "storage"
                  ? { anchor: "credential-library" }
                  : {}),
            })}
            navTarget={memoryNav}
            onNavTargetHandled={handleMemoryNavHandled}
            registerLeaveGuard={registerGuardFor.knowledge}
          />
        );
      case "bot":
        return (
          <LivePartnersPage
            isActive={active === "bot"}
            navTarget={partnersNav}
            onNavTargetHandled={handlePartnersNavHandled}
            onOpenSheHome={() => handleNavigate({ type: "home", focus: "chat" })}
            onOpenSettings={(section, anchor) => handleNavigate({
              type: "settings",
              section: section ?? "security",
              ...(anchor !== undefined
                ? { anchor }
                : section === undefined || section === "security"
                  ? { anchor: "bot-policy-panel" }
                  : {}),
            })}
            onOpenProjectField={(projectKey, view) => handleNavigate({
              type: "project",
              key: projectKey,
              view: view ?? "settings",
            })}
            registerLeaveGuard={registerGuardFor.bot}
          />
        );
      case "evolution":
        return (
          <SheHomePage
            isActive={active === "evolution"}
            openSession={openSessionForShe}
            onOpenSettings={() => handleNavigate({ type: "settings", section: "prefs" })}
            navTarget={homeNav}
            onNavTargetHandled={handleHomeNavHandled}
            onProposalNavResult={handleProposalNavResult}
          />
        );
      case "settings":
        return renderSettingsContent(active === "settings");
    }
  };

  return (
    <StudioContext.Provider value={studioValue}>
      <div className="n1-shell sf-soul-shell" data-theme={scheme} data-page={active} data-pending-ingest={pendingIngestRunId} style={tokensToCssVars(palette)}>
        <style>{shellStyles}</style>
        {/* Single always-mounted first-run float (ports to body in the onboarding module),
            deliberately outside the lazy per-tab panels so manual re-open works from any page
            without hidden-project remount flashes or duplicate surfaces. */}
        <OnboardingFirstRunCard />
        <FeedbackLayer>
        <header className="n1-shell-bar sf-soul-topbar" style={{ height: 56, minHeight: 56, flex: "none" }}>
          <button
            type="button"
            className="sf-soul-brand n1-shell-brand"
            aria-label="唤醒超级肥鱼"
            title="回到日常总控，和超级肥鱼对话"
            onClick={() => handleNavigate({ type: "home", focus: "chat" })}
          >
            <SuperfishBrandMark size={24} />
          </button>
          <div
            role="tablist"
            aria-label="主导航"
            className="sf-soul-main-tabs n1-shell-tabs"
            aria-owns={TABLIST_ARIA_OWNS}
          >
            {MAIN_TAB_META.map(({ id, label }) => renderTabButton(id, label))}
          </div>
          <div className="n1-shell-bar-actions sf-soul-topbar-actions">
            <button
              type="button"
              className="sf-soul-search-btn"
              aria-label="全局搜索"
              title="全局搜索（Ctrl K）"
              onClick={openGlobalSearch}
            >
              <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
            </button>
            <OnboardingGuideEntry
              onOpenProject={(projectKey) => handleNavigate({ type: "project", key: projectKey, view: "goal" })}
              onOpenSession={(sessionId) => handleOpenHostSessionSafe(sessionId)}
            />
            <StarEntry />
            {renderTabButton("settings", "设置")}
          </div>
        </header>
        {shellAlert && (
          <Feedback
            key={`shell-alert-${shellAlert}`}
            className="sf-soul-banner"
            roleOnCard
            tone="danger"
            message={shellAlert}
            persistent
            dismissLabel="关闭导航提示"
            onDismiss={() => setShellAlert(undefined)}
          />
        )}
        {shellNotice && (
          <Feedback
            key={`shell-notice-${shellNotice}`}
            tone="ok"
            message={shellNotice}
            dismissLabel="关闭导航提示"
            onDismiss={() => setShellNotice(undefined)}
          />
        )}
        <ShellActiveTabContext.Provider value={active}>
          {SOUL_TABS.map((id) => (
            <div
              key={id}
              role="tabpanel"
              className="sf-soul-panel"
              id={`sf-soul-panel-${id}`}
              aria-labelledby={`sf-soul-tab-${id}`}
              hidden={active !== id}
              style={{ display: active === id ? "block" : "none", flex: 1, minHeight: 0, height: "100%", overflow: "hidden" }}
            >
              {visited.has(id) && (
                <SurfaceScopeContext.Provider value={{ density: "full", surface: "panel", resolvedTheme: scheme, themeMode: scheme, zone: PANEL_ZONES[id] }}>
                  <div
                    className="sf-soul-panel-stage"
                    data-overflow={id === "evolution" ? "auto" : "hidden"}
                  >
                    {renderPanelInner(id)}
                  </div>
                </SurfaceScopeContext.Provider>
              )}
            </div>
          ))}
          <SurfaceScopeContext.Provider value={{ density: "full", surface: "panel", resolvedTheme: scheme, themeMode: scheme, zone: "home" }}>
            {props.selfHome}
          </SurfaceScopeContext.Provider>
        </ShellActiveTabContext.Provider>
        <GlobalSearchDialog
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          onOpenSession={(id) => handleOpenAnySession(id)}
          onOpenCorpusSearch={handleOpenCorpusSearch}
        />
        {ingestRunId !== undefined && (
          <SfDialog
            open
            layoutKind="reader"
            title="入库任务进度"
            width="min(920px, 94vw)"
            onClose={() => setIngestRunId(undefined)}
            data-testid="shell-ingest-progress-dialog"
          >
            <IngestProgressCard key={ingestRunId} runId={ingestRunId} apiBase="/superfish/api/v3" />
          </SfDialog>
        )}
        </FeedbackLayer>
      </div>
    </StudioContext.Provider>
  );
}

export default StageN1Shell;
