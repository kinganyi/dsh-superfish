/**
 * 「超级肥鱼 · 日常总控」直连会话状态机（`src/client/home/useDailySession.ts`）。
 *
 * 职责：
 *  - 进入页面只做只读 GET `/home/daily-session`；无会话时绝不自动 POST /open，也不从会话列表里挑最近会话；
 *  - 有目标后首屏 GET messages，后续用 `after=lastSeq` 做增量轮询（默认 4s）与手动刷新；
 *  - 停用（切 tab / 卸载）或目标切换时中止读请求、清空旧目标数据并递增代次，迟到响应一律丢弃；
 *  - 仅用户显式调用 `send(text)` 才 POST /send；只认可与当前目标、本次 requestId 完全匹配的 `admitted:true`；
 *    回执带 runStage 时如实区分已消费/已完成/终止错误/尚未确认开跑（unconfirmed 只给警示，不给绿色成功）；
 *  - 同目标同文本失败重试复用同一 requestId（宿主幂等），成功或目标/文本变化后换新 requestId；
 *  - 成功只标「已入队」并等待真实轮询带回她的回复，绝不伪造助手消息；失败保稿由调用方依据返回值处理。
 *  - 手动刷新发现旗舰目标漂移（hostSessionId 变化）时**不静默切换/不换发**：保留旧目标与消息，
 *    暴露 `drift` 且阻塞发送，只有用户显式 `switchDriftedTarget()` 才切换到新目标。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  HOME_COPY,
  HOME_DAILY_PAGE_LIMIT,
  HOME_DAILY_POLL_MS,
  HOME_SUCCESS_NOTICE_MS,
} from "./homeModel.ts";
import {
  fetchDailyMessages,
  fetchDailySession,
  newDailyRequestId,
  normalizeDailyMessages,
  openDailySession,
  sendDailyMessage,
  type DailySessionMessage,
  type DailySessionTarget,
  type DailyRunStage,
} from "./dailySessionApi.ts";

export type DailySessionPhase = "inactive" | "loading" | "ready" | "error";
export type DailyMessagesPhase = "idle" | "loading" | "ready" | "error";

export interface DailyNoticeState {
  readonly tone: "ok" | "warn";
  readonly text: string;
  readonly seq: number;
}

export interface DailyEnqueuedItem {
  readonly requestId: string;
  readonly sessionId: string;
  readonly text: string;
  readonly atMs: number;
  /** 发送时的 lastSeq 基线：只有基线之后、文本相同的真实用户消息才会替代本地「已入队」气泡。 */
  readonly baselineSeq: number;
  /** 回执的运行确认阶段（legacy = 旧后端无 runStage，仅按入队旧语义展示）。 */
  readonly runStage?: DailyRunStage | "legacy";
}

export interface DailySendOutcome {
  readonly accepted: boolean;
  readonly text: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly reason?: string;
  readonly runStage?: DailyRunStage;
  readonly runConfirmed?: boolean;
  readonly runCode?: string;
  readonly runMessage?: string;
}

/** 手动刷新时发现的旗舰目标漂移：仅提示并阻塞发送，绝不自动切换。 */
export interface DailyTargetDrift {
  readonly from: DailySessionTarget;
  readonly to: DailySessionTarget;
}

export interface UseDailySessionOptions {
  /** 页面是否在前台（SheHomePage 传入 isActive；false 时停轮询、中止读请求、清空旧目标数据）。 */
  readonly active: boolean;
  readonly pollMs?: number;
  readonly noticeMs?: number;
  readonly pageLimit?: number;
  /** 轮询/刷新带回新的真实助手回复时回调（用于舞台「真实新回复」反应）。 */
  readonly onNewAssistantReply?: (message: DailySessionMessage) => void;
}

export interface UseDailySessionResult {
  readonly session: DailySessionTarget | null;
  readonly sessionPhase: DailySessionPhase;
  readonly sessionError: string | null;
  readonly messages: readonly DailySessionMessage[];
  readonly messagesPhase: DailyMessagesPhase;
  readonly messagesError: string | null;
  readonly lastSeq: number | null;
  readonly enqueued: readonly DailyEnqueuedItem[];
  readonly pollError: string | null;
  readonly refreshing: boolean;
  readonly opening: boolean;
  readonly sending: boolean;
  readonly notice: DailyNoticeState | null;
  readonly drift: DailyTargetDrift | null;
  readonly clearNotice: () => void;
  /** 仅在用户显式点击「开启日常会话」时调用；失败重试复用同一 requestId。 */
  readonly open: () => Promise<boolean>;
  /** 手动刷新：先复核目标；目标切换则清旧记录整屏重载，同目标则增量 after。 */
  readonly refresh: () => Promise<void>;
  /** 用户显式确认后才把当前目标切换到刷新发现的新旗舰会话。 */
  readonly switchDriftedTarget: () => Promise<void>;
  /** 发送：返回真实入队结果，调用方据此决定是否清稿（发送途中新稿不得被清）。 */
  readonly send: (text: string) => Promise<DailySendOutcome>;
}

type LoadOutcome =
  | { readonly ok: true; readonly aborted: false }
  | { readonly ok: false; readonly aborted: boolean; readonly message: string };

function mergeMessages(
  previous: readonly DailySessionMessage[],
  incoming: readonly DailySessionMessage[],
): DailySessionMessage[] {
  return normalizeDailyMessages([...previous, ...incoming]);
}

function maxAssistantSeq(messages: readonly DailySessionMessage[]): number | null {
  let max: number | null = null;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (max === null || message.seq > max) max = message.seq;
  }
  return max;
}

const UNCONFIRMED_NOTICE_TEXT = "已进入她的会话队列，但尚未确认她开始处理。";
const CONFIRMED_NOTICE_TEXT = "已确认她开始处理。";
const DRIFT_BLOCK_NOTICE = "旗舰会话已变化，尚未切换；请先确认改用新会话，避免发错目标。";

export function useDailySession(options: UseDailySessionOptions): UseDailySessionResult {
  const active = options.active;
  const pollMs = typeof options.pollMs === "number" && options.pollMs >= 0 ? options.pollMs : HOME_DAILY_POLL_MS;
  const noticeMs = typeof options.noticeMs === "number" && options.noticeMs >= 0 ? options.noticeMs : HOME_SUCCESS_NOTICE_MS;
  const pageLimit = typeof options.pageLimit === "number" && options.pageLimit > 0 ? options.pageLimit : HOME_DAILY_PAGE_LIMIT;

  const [session, setSession] = useState<DailySessionTarget | null>(null);
  const [sessionPhase, setSessionPhase] = useState<DailySessionPhase>("inactive");
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly DailySessionMessage[]>([]);
  const [messagesPhase, setMessagesPhase] = useState<DailyMessagesPhase>("idle");
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [lastSeq, setLastSeq] = useState<number | null>(null);
  const [enqueued, setEnqueued] = useState<readonly DailyEnqueuedItem[]>([]);
  const [pollError, setPollError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<DailyNoticeState | null>(null);
  const noticeRef = useRef<DailyNoticeState | null>(null);
  const [drift, setDrift] = useState<DailyTargetDrift | null>(null);

  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const sessionRef = useRef<DailySessionTarget | null>(null);
  const driftRef = useRef<DailyTargetDrift | null>(null);
  const pendingUnconfirmedRef = useRef<Map<string, number>>(new Map());
  const sessionPhaseRef = useRef<DailySessionPhase>("inactive");
  const messagesRef = useRef<readonly DailySessionMessage[]>([]);
  const messagesPhaseRef = useRef<DailyMessagesPhase>("idle");
  const lastSeqRef = useRef<number | null>(null);
  const epochRef = useRef(0);
  const abortReadRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const pollInFlightRef = useRef(false);
  const manualRefreshRef = useRef(false);
  const openingRef = useRef(false);
  const openRequestRef = useRef<string | null>(null);
  const inFlightSendRef = useRef(false);
  const sendAttemptRef = useRef<{ readonly key: string; readonly requestId: string } | null>(null);
  const lastAnnouncedAssistantSeqRef = useRef<number | null>(null);
  const noticeSeqRef = useRef(0);
  const onNewReplyRef = useRef(options.onNewAssistantReply);
  onNewReplyRef.current = options.onNewAssistantReply;
  const pageLimitRef = useRef(pageLimit);
  pageLimitRef.current = pageLimit;

  const setSessionBoth = (next: DailySessionTarget | null): void => {
    sessionRef.current = next;
    setSession(next);
  };
  const setSessionPhaseBoth = (next: DailySessionPhase): void => {
    sessionPhaseRef.current = next;
    setSessionPhase(next);
  };
  const setMessagesBoth = (next: readonly DailySessionMessage[]): void => {
    messagesRef.current = next;
    setMessages(next);
  };
  const setMessagesPhaseBoth = (next: DailyMessagesPhase): void => {
    messagesPhaseRef.current = next;
    setMessagesPhase(next);
  };
  const setLastSeqBoth = (next: number | null): void => {
    lastSeqRef.current = next;
    setLastSeq(next);
  };
  const setDriftBoth = (next: DailyTargetDrift | null): void => {
    driftRef.current = next;
    setDrift(next);
  };
  const pushNotice = useCallback((tone: "ok" | "warn", text: string): void => {
    noticeSeqRef.current += 1;
    const next = { tone, text, seq: noticeSeqRef.current };
    noticeRef.current = next;
    setNotice(next);
  }, []);
  const clearNotice = useCallback((): void => {
    noticeRef.current = null;
    setNotice(null);
  }, []);

  const clearPollTimer = (): void => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const isActiveEpoch = (epoch: number): boolean =>
    mountedRef.current && activeRef.current && epochRef.current === epoch;
  const isTargetCurrent = (epoch: number, hostSessionId: string): boolean =>
    isActiveEpoch(epoch) && sessionRef.current?.hostSessionId === hostSessionId;

  const pruneEnqueued = (currentMessages: readonly DailySessionMessage[]): void => {
    setEnqueued((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter(
        (item) => !currentMessages.some(
          (m) => m.role === "user"
            && m.seq > item.baselineSeq
            && (m.requestId ? m.requestId === item.requestId : m.text === item.text),
        ),
      );
      return next.length === prev.length ? prev : next;
    });
  };

  /** 轮询看到带 requestId 的真实 user 消息后，把「尚未确认」警示升级为“已确认她开始处理”。 */
  const reconcileRunConfirmation = (incoming: readonly DailySessionMessage[]): void => {
    const pending = pendingUnconfirmedRef.current;
    if (pending.size === 0) return;
    let confirmedAny = false;
    for (const m of incoming) {
      if (m.role !== "user" || !m.requestId) continue;
      const baseline = pending.get(m.requestId);
      if (baseline !== undefined && m.seq > baseline) {
        pending.delete(m.requestId);
        confirmedAny = true;
      }
    }
    if (confirmedAny) {
      const prev = noticeRef.current;
      if (prev && prev.tone === "warn" && prev.text === UNCONFIRMED_NOTICE_TEXT) {
        noticeSeqRef.current += 1;
        const next = { tone: "ok" as const, text: CONFIRMED_NOTICE_TEXT, seq: noticeSeqRef.current };
        noticeRef.current = next;
        setNotice(next);
      }
    }
  };

  /** 切换/清理目标时同步重置全部目标相关状态与代次。 */
  const resetTargetState = (): void => {
    setSessionBoth(null);
    setDriftBoth(null);
    setMessagesBoth([]);
    setLastSeqBoth(null);
    setEnqueued([]);
    pendingUnconfirmedRef.current.clear();
    lastAnnouncedAssistantSeqRef.current = null;
  };

  const beginNewReadEpoch = (): { epoch: number; signal?: AbortSignal } => {
    epochRef.current += 1;
    abortReadRef.current?.abort();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    abortReadRef.current = controller;
    return { epoch: epochRef.current, signal: controller?.signal };
  };

  const loadMessages = async (
    target: DailySessionTarget,
    request: { readonly epoch: number; readonly mode: "full" | "incremental"; readonly signal?: AbortSignal },
  ): Promise<LoadOutcome> => {
    const useIncremental = request.mode === "incremental" && lastSeqRef.current !== null;
    const after = useIncremental ? lastSeqRef.current! : undefined;
    if (request.mode === "full") {
      setMessagesPhaseBoth("loading");
      setMessagesError(null);
    }
    const result = await fetchDailyMessages({
      sessionId: target.hostSessionId,
      ...(after !== undefined ? { after } : {}),
      limit: pageLimitRef.current,
      signal: request.signal,
    });
    if (!isTargetCurrent(request.epoch, target.hostSessionId)) {
      return { ok: false, aborted: true, message: "请求已取消" };
    }
    if (!result.ok) {
      if (result.aborted) return { ok: false, aborted: true, message: result.message };
      if (request.mode === "full" || lastSeqRef.current === null) {
        setMessagesPhaseBoth("error");
        setMessagesError(result.message);
        setPollError(null);
      } else {
        setPollError(result.message);
      }
      return { ok: false, aborted: false, message: result.message };
    }
    const page = result.data;
    if (request.mode === "full" || lastSeqRef.current === null) {
      const normalized = normalizeDailyMessages(page.messages);
      setMessagesBoth(normalized);
      setLastSeqBoth(page.lastSeq);
      const historyMax = maxAssistantSeq(normalized);
      if (historyMax !== null) {
        lastAnnouncedAssistantSeqRef.current = Math.max(lastAnnouncedAssistantSeqRef.current ?? -1, historyMax);
      }
      setMessagesPhaseBoth("ready");
      setMessagesError(null);
      setPollError(null);
      pruneEnqueued(normalized);
      reconcileRunConfirmation(page.messages);
      return { ok: true, aborted: false };
    }
    const previousLastSeq = lastSeqRef.current!;
    const merged = mergeMessages(messagesRef.current, page.messages);
    setMessagesBoth(merged);
    setLastSeqBoth(Math.max(previousLastSeq, page.lastSeq));
    setMessagesPhaseBoth("ready");
    setMessagesError(null);
    setPollError(null);
    pruneEnqueued(merged);
    reconcileRunConfirmation(page.messages);
    const announced = lastAnnouncedAssistantSeqRef.current ?? -1;
    const freshReplies = page.messages
      .filter((m) => m.role === "assistant" && m.seq > previousLastSeq && m.seq > announced)
      .sort((a, b) => a.seq - b.seq);
    if (freshReplies.length > 0) {
      const latest = freshReplies[freshReplies.length - 1]!;
      lastAnnouncedAssistantSeqRef.current = Math.max(announced, ...freshReplies.map((m) => m.seq));
      onNewReplyRef.current?.(latest);
    }
    return { ok: true, aborted: false };
  };

  // ── 生命周期：active 进入时只读拉取；离开时中止并清空，迟到响应由 epoch 拒绝 ───────────
  useEffect(() => {
    activeRef.current = active;
    clearPollTimer();
    pollInFlightRef.current = false;
    if (!active) {
      epochRef.current += 1;
      abortReadRef.current?.abort();
      abortReadRef.current = null;
      resetTargetState();
      setSessionPhaseBoth("inactive");
      setMessagesPhaseBoth("idle");
      setSessionError(null);
      setMessagesError(null);
      setPollError(null);
      setRefreshing(false);
      noticeRef.current = null;
      setNotice(null);
      return undefined;
    }
    const { epoch, signal } = beginNewReadEpoch();
    setSessionPhaseBoth("loading");
    setSessionError(null);
    setMessagesPhaseBoth("loading");
    setMessagesError(null);
    setPollError(null);
    noticeRef.current = null;
    setNotice(null);
    resetTargetState();
    void (async () => {
      const result = await fetchDailySession({ signal });
      if (!isActiveEpoch(epoch)) return;
      if (!result.ok) {
        if (result.aborted) return;
        setSessionPhaseBoth("error");
        setSessionError(result.message);
        setMessagesPhaseBoth("idle");
        return;
      }
      if (result.data === null) {
        setSessionPhaseBoth("ready");
        setMessagesPhaseBoth("ready");
        return;
      }
      const target = result.data;
      setSessionBoth(target);
      setSessionPhaseBoth("ready");
      const outcome = await loadMessages(target, { epoch, mode: "full", signal });
      if (!outcome.ok && !outcome.aborted && isActiveEpoch(epoch)) {
        setMessagesError(outcome.message);
      }
    })();
    const controller = abortReadRef.current;
    return () => {
      controller?.abort();
      if (abortReadRef.current === controller) abortReadRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // ── 卸载清理 ────────────────────────────────────────────────────────────────
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      clearPollTimer();
      abortReadRef.current?.abort();
      abortReadRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 成功提示自动消失（失败提示保留到下一次操作） ─────────────────────────────
  useEffect(() => {
    if (!notice || notice.tone !== "ok") return undefined;
    const timer = window.setTimeout(() => {
      setNotice((prev) => (prev && prev.seq === notice.seq ? null : prev));
    }, noticeMs);
    return () => window.clearTimeout(timer);
  }, [notice, noticeMs]);

  // ── 适度轮询：仅在目标就绪且页面前台时，每 pollMs 做一次增量读取 ─────────────
  useEffect(() => {
    if (!active || sessionPhase !== "ready" || !session) return undefined;
    const epoch = epochRef.current;
    const targetId = session.hostSessionId;
    const tick = async (): Promise<void> => {
      pollTimerRef.current = null;
      if (!isTargetCurrent(epoch, targetId)) return;
      const hidden = typeof document !== "undefined" && document.hidden === true;
      if (!pollInFlightRef.current && !manualRefreshRef.current && !hidden) {
        pollInFlightRef.current = true;
        try {
          const target = sessionRef.current;
          if (target && target.hostSessionId === targetId) {
            const needsFull = messagesPhaseRef.current === "error" || messagesPhaseRef.current === "idle";
            await loadMessages(target, {
              epoch,
              mode: needsFull ? "full" : "incremental",
              signal: abortReadRef.current?.signal,
            });
          }
        } finally {
          pollInFlightRef.current = false;
        }
      }
      if (isTargetCurrent(epoch, targetId)) {
        pollTimerRef.current = window.setTimeout(() => {
          void tick();
        }, pollMs);
      }
    };
    pollTimerRef.current = window.setTimeout(() => {
      void tick();
    }, pollMs);
    return () => {
      clearPollTimer();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sessionPhase, session?.hostSessionId, pollMs]);

  // ── 显式开启会话（无会话按钮触发，绝不自动调用） ─────────────────────────────
  const open = useCallback(async (): Promise<boolean> => {
    if (!activeRef.current || openingRef.current) return false;
    if (sessionRef.current) return true;
    openingRef.current = true;
    setOpening(true);
    const requestId = openRequestRef.current ?? newDailyRequestId("daily-open");
    openRequestRef.current = requestId;
    const epoch = epochRef.current;
    try {
      const result = await openDailySession({ requestId });
      if (result.ok) {
        openRequestRef.current = null;
        if (!isActiveEpoch(epoch)) return true;
        const target = result.data.session;
        const next = beginNewReadEpoch();
        resetTargetState();
        setSessionBoth(target);
        setSessionPhaseBoth("ready");
        setMessagesPhaseBoth("loading");
        setMessagesError(null);
        setPollError(null);
        pushNotice("ok", result.data.reused ? HOME_COPY.openDailyReusedNotice : HOME_COPY.openDailyDoneNotice);
        const outcome = await loadMessages(target, { epoch: next.epoch, mode: "full", signal: next.signal });
        if (!outcome.ok && !outcome.aborted && isActiveEpoch(next.epoch)) {
          setMessagesError(outcome.message);
          pushNotice("warn", `${HOME_COPY.openDailyFailedPrefix}：${outcome.message}`);
        }
        return true;
      }
      if (result.aborted) return false;
      if (isActiveEpoch(epoch)) {
        pushNotice("warn", `${HOME_COPY.openDailyFailedPrefix}：${result.message}`);
      }
      return false;
    } finally {
      openingRef.current = false;
      if (mountedRef.current) setOpening(false);
    }
  }, [pushNotice]);

  // ── 手动刷新：复核目标；目标变化则整屏重载，同目标按 after 增量 ───────────────
  const refresh = useCallback(async (): Promise<void> => {
    if (!activeRef.current || manualRefreshRef.current) return;
    manualRefreshRef.current = true;
    setRefreshing(true);
    const epoch = epochRef.current;
    try {
      const previous = sessionRef.current;
      const result = await fetchDailySession({ signal: abortReadRef.current?.signal });
      if (!isActiveEpoch(epoch)) return;
      if (!result.ok) {
        if (result.aborted) return;
        if (sessionPhaseRef.current === "ready" && messagesPhaseRef.current === "ready") {
          pushNotice("warn", `${HOME_COPY.refreshFailedPrefix}：${result.message}`);
        } else {
          setSessionPhaseBoth("error");
          setSessionError(result.message);
        }
        return;
      }
      const next = result.data;
      if (next === null) {
        resetTargetState();
        setSessionPhaseBoth("ready");
        setMessagesPhaseBoth("ready");
        setMessagesError(null);
        setPollError(null);
        pushNotice(
          "warn",
          previous ? HOME_COPY.sessionUnavailableNotice : HOME_COPY.refreshNoSessionNotice,
        );
        return;
      }
      if (!previous) {
        const fresh = beginNewReadEpoch();
        resetTargetState();
        setSessionBoth(next);
        setSessionPhaseBoth("ready");
        setMessagesPhaseBoth("loading");
        setMessagesError(null);
        setPollError(null);
        const outcome = await loadMessages(next, { epoch: fresh.epoch, mode: "full", signal: fresh.signal });
        if (isActiveEpoch(fresh.epoch)) {
          if (outcome.ok) pushNotice("ok", HOME_COPY.refreshedNotice);
          else if (!outcome.aborted) pushNotice("warn", `${HOME_COPY.refreshFailedPrefix}：${outcome.message}`);
        }
        return;
      }
      if (previous.hostSessionId !== next.hostSessionId) {
        // 目标漂移：绝不静默切换/换发。保留旧目标、旧消息与旧草稿，只给出显式确认入口。
        setDriftBoth({ from: previous, to: next });
        const fromLabel = previous.title || previous.hostSessionId;
        const toLabel = next.title || next.hostSessionId;
        pushNotice(
          "warn",
          `旗舰会话已变为「${toLabel}」，当前仍停留在「${fromLabel}」，未自动切换；请确认后点「改用新会话」。`,
        );
        return;
      }
      // 同一 hostSessionId：同步真实标题/botId 元数据；若此前有漂移且现在又回到本目标则解除阻塞。
      if (driftRef.current) setDriftBoth(null);
      if (previous.title !== next.title || previous.botId !== next.botId) setSessionBoth(next);
      const ready = messagesPhaseRef.current === "ready" && lastSeqRef.current !== null;
      const outcome = await loadMessages(next, {
        epoch,
        mode: ready ? "incremental" : "full",
        signal: abortReadRef.current?.signal,
      });
      if (!isActiveEpoch(epoch)) return;
      if (outcome.ok) {
        // 若这次刷新恰好消费到了运行确认，保留“已确认她开始处理”而不是被“已刷新到最新”覆盖。
        if (noticeRef.current?.text !== CONFIRMED_NOTICE_TEXT) pushNotice("ok", HOME_COPY.refreshedNotice);
      }
      else if (!outcome.aborted) pushNotice("warn", `${HOME_COPY.refreshFailedPrefix}：${outcome.message}`);
    } finally {
      manualRefreshRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }, [pushNotice]);

  // ── 显式确认切换漂移目标（只有用户点击才执行；发送在漂移期间被阻塞） ──────────
  const switchDriftedTarget = useCallback(async (): Promise<void> => {
    if (!activeRef.current) return;
    const pending = driftRef.current;
    if (!pending) return;
    const target = pending.to;
    const fresh = beginNewReadEpoch();
    resetTargetState();
    setSessionBoth(target);
    setSessionPhaseBoth("ready");
    setMessagesPhaseBoth("loading");
    setMessagesError(null);
    setPollError(null);
    noticeRef.current = null;
    setNotice(null);
    pushNotice("ok", `已切换到新的旗舰会话「${target.title || target.hostSessionId}」。`);
    const outcome = await loadMessages(target, { epoch: fresh.epoch, mode: "full", signal: fresh.signal });
    if (!outcome.ok && !outcome.aborted && isActiveEpoch(fresh.epoch)) {
      setMessagesError(outcome.message);
      pushNotice("warn", `${HOME_COPY.refreshFailedPrefix}：${outcome.message}`);
    }
  }, [pushNotice]);

  // ── 用户发送：仅显式调用；请求不随切页中止，但迟到回执绝不落到别的目标上 ─────────
  const send = useCallback(async (rawText: string): Promise<DailySendOutcome> => {
    const text = rawText.trim();
    const target = sessionRef.current;
    const base: DailySendOutcome = {
      accepted: false,
      text,
      sessionId: target?.hostSessionId ?? "",
      requestId: "",
    };
    if (!text || !activeRef.current || inFlightSendRef.current) return base;
    if (!target) {
      pushNotice("warn", HOME_COPY.sendNoSessionNotice);
      return base;
    }
    if (driftRef.current) {
      pushNotice("warn", DRIFT_BLOCK_NOTICE);
      return base;
    }
    const key = `${target.hostSessionId}\n${text}`;
    const existing = sendAttemptRef.current;
    const attempt = existing && existing.key === key
      ? existing
      : { key, requestId: newDailyRequestId("daily-send") };
    sendAttemptRef.current = attempt;
    inFlightSendRef.current = true;
    setSending(true);
    try {
      const result = await sendDailyMessage({
        sessionId: target.hostSessionId,
        text,
        requestId: attempt.requestId,
      });
      const accepted = result.ok
        && result.data.admitted === true
        && result.data.sessionId === target.hostSessionId
        && result.data.requestId === attempt.requestId;
      if (accepted && result.ok) {
        sendAttemptRef.current = null;
        const runStage = result.data.runStage;
        const confirmStage: DailyEnqueuedItem["runStage"] = runStage ?? "legacy";
        const stillSameTarget = mountedRef.current
          && activeRef.current
          && sessionRef.current?.hostSessionId === target.hostSessionId;
        if (stillSameTarget) {
          const baselineSeq = lastSeqRef.current ?? -1;
          setEnqueued((prev) => (
            prev.some((item) => item.requestId === attempt.requestId)
              ? prev
              : [...prev, {
                  requestId: attempt.requestId,
                  sessionId: target.hostSessionId,
                  text,
                  atMs: Date.now(),
                  baselineSeq,
                  runStage: confirmStage,
                }]
          ));
          if (runStage === "unconfirmed") {
            pendingUnconfirmedRef.current.set(attempt.requestId, baselineSeq);
            pushNotice("warn", UNCONFIRMED_NOTICE_TEXT);
          } else if (runStage === "consumed" || runStage === "completed") {
            pushNotice(
              "ok",
              runStage === "completed"
                ? "已送入她的会话队列，本轮回复已完成。"
                : "已送入她的会话队列，已确认她开始处理。",
            );
          } else if (runStage === "error") {
            const detail = result.data.runMessage || "目标会话回合运行失败";
            const code = result.data.runCode ? `（${result.data.runCode}）` : "";
            pushNotice("warn", `已入队，但本轮运行未成功${code}：${detail}`);
          } else {
            // 旧后端回执没有 runStage：仅按旧契约展示“已入队”，不推断为已开跑。
            pushNotice("ok", HOME_COPY.sentNotice);
          }
          const epoch = epochRef.current;
          void loadMessages(target, {
            epoch,
            mode: "incremental",
            signal: abortReadRef.current?.signal,
          });
        }
        return {
          accepted: true,
          text,
          sessionId: target.hostSessionId,
          requestId: attempt.requestId,
          ...(runStage !== undefined ? { runStage, runConfirmed: result.data.runConfirmed === true } : {}),
          ...(result.data.runCode ? { runCode: result.data.runCode } : {}),
          ...(result.data.runMessage ? { runMessage: result.data.runMessage } : {}),
        };
      }
      const reason = result.ok
        ? "宿主没有确认入队，消息未送入会话。"
        : result.message;
      const stillSameTarget = mountedRef.current
        && activeRef.current
        && sessionRef.current?.hostSessionId === target.hostSessionId;
      if (stillSameTarget) {
        pushNotice("warn", `${HOME_COPY.sendFailedPrefix}：${reason}`);
      }
      return {
        accepted: false,
        text,
        sessionId: target.hostSessionId,
        requestId: attempt.requestId,
        reason,
      };
    } finally {
      inFlightSendRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  }, [pushNotice]);

  return {
    session,
    sessionPhase,
    sessionError,
    messages,
    messagesPhase,
    messagesError,
    lastSeq,
    enqueued,
    pollError,
    refreshing,
    opening,
    sending,
    notice,
    drift,
    clearNotice,
    open,
    refresh,
    switchDriftedTarget,
    send,
  };
}
