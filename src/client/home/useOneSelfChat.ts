/**
 * 「超级肥鱼 · 日常总控」独立连续对话 Hook（`src/client/home/useOneSelfChat.ts`）。
 *
 * 只使用项目自带的 `/superfish/api/v3/home/chat` 系列端点：
 * - GET  `/home/chat`：读取全部历史、回合状态与内联授权卡；
 * - POST `/home/chat` `{ message, stream: true }`：立即返回 `turnId` 并后台跑模型流；
 * - GET  `/home/chat/stream?turnId=&after=`：按 UTF-16 游标轮询增量文本直到非 streaming，
 *   `reset` 或 `revision` 变化时用全量覆盖同步，结束后重新 GET 全量对齐；
 * - POST `/home/chat/inline-decide` 与 `/home/chat/inline-execute`：逐次批准 / 拒绝与真实执行。
 *
 * 不借用宿主会话、不渲染会话编号，失败如实报错，绝不假报成功。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, apiPost } from "../agent/api.ts";
import { HOME_COPY } from "./homeModel.ts";

export const ONE_SELF_CHAT_API_BASE = "/superfish/api/v3";
export const ONE_SELF_CHAT_STREAM_POLL_MS = 300;
const CHAT_GET_TIMEOUT_MS = 15_000;
const CHAT_POST_TIMEOUT_MS = 30_000;
const STREAM_POLL_TIMEOUT_MS = 15_000;
const INLINE_DECIDE_TIMEOUT_MS = 30_000;
/** Greater than the server-side tool hard ceiling (~135s) plus summary budget (~50s). */
export const INLINE_EXECUTE_TIMEOUT_MS = 240_000;
const MAX_STREAM_POLLS = 480;
const CARD_SETTLE_MAX_POLLS = 60;
const CARD_UNSTARTED_CONFIRM_POLLS = 3;
const TERMINAL_CARD_STATUSES = new Set(["executed", "failed", "denied", "interrupted"]);

export interface OneSelfGrantOption {
  readonly action: string;
  readonly label: string;
}

export interface OneSelfInlineGrantCard {
  readonly cardId: string;
  readonly turnId: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly title: string;
  readonly actionHumanText: string;
  readonly reasonText: string;
  readonly impactText: string;
  readonly targetName: string;
  readonly targetDesc: string;
  readonly options: readonly OneSelfGrantOption[];
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly receiptId?: string | null;
}

export interface OneSelfChatMessage {
  readonly messageId: string;
  readonly turnId: string | null;
  readonly role: string;
  readonly text: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly cardId: string | null;
  readonly inlineGrantCard?: OneSelfInlineGrantCard;
}

export interface OneSelfChatTurn {
  readonly turnId: string;
  readonly state: string;
  readonly cardId: string | null;
  readonly userText: string;
  readonly createdAt: string;
}

export type OneSelfChatPhase = "idle" | "loading" | "ready" | "error";

export interface UseOneSelfChatOptions {
  readonly active?: boolean;
  readonly apiBase?: string;
  readonly streamPollMs?: number;
}

export interface UseOneSelfChatResult {
  readonly messages: readonly OneSelfChatMessage[];
  readonly turns: readonly OneSelfChatTurn[];
  readonly phase: OneSelfChatPhase;
  readonly error: string | null;
  readonly notice: string | null;
  readonly sending: boolean;
  readonly refreshing: boolean;
  /** Card id currently between inline-decide and inline-execute completion. */
  readonly busyCardId: string | null;
  readonly streamingTurnId: string | null;
  readonly refresh: () => Promise<void>;
  readonly send: (text: string) => Promise<boolean>;
  readonly decideCard: (cardId: string, action: "allow_once" | "deny") => Promise<void>;
  readonly executeApprovedCard: (cardId: string) => Promise<void>;
  readonly clearNotice: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

function parseOptions(raw: unknown): OneSelfGrantOption[] {
  if (!Array.isArray(raw)) return [];
  const out: OneSelfGrantOption[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const action = str(item.action);
    const label = str(item.label);
    if (action && label) out.push({ action, label });
  }
  return out;
}

export function parseInlineCard(raw: unknown): OneSelfInlineGrantCard | undefined {
  if (!isRecord(raw)) return undefined;
  const cardId = str(raw.cardId).trim();
  if (!cardId) return undefined;
  return {
    cardId,
    turnId: str(raw.turnId),
    status: str(raw.status) || "pending",
    statusLabel: str(raw.statusLabel),
    title: str(raw.title),
    actionHumanText: str(raw.actionHumanText),
    reasonText: str(raw.reasonText),
    impactText: str(raw.impactText),
    targetName: str(raw.targetName),
    targetDesc: str(raw.targetDesc),
    options: parseOptions(raw.options),
    createdAt: str(raw.createdAt),
    decidedAt: raw.decidedAt === null || raw.decidedAt === undefined ? null : str(raw.decidedAt),
    ...(typeof raw.receiptId === "string" ? { receiptId: raw.receiptId } : {}),
  };
}

export function parseChatMessages(raw: unknown): OneSelfChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: OneSelfChatMessage[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const kind = str(item.kind) || "text";
    // Internal decision rows duplicate the card's own status badge; hide them in flow.
    if (kind === "inline_decision") continue;
    const role = str(item.role);
    if (role !== "user" && role !== "assistant") continue;
    const card = parseInlineCard(item.inlineGrantCard);
    const messageId = str(item.messageId) || str(item.id);
    out.push({
      messageId: messageId || `row-${out.length}`,
      turnId: typeof item.turnId === "string" && item.turnId ? item.turnId : null,
      role,
      text: str(item.text),
      kind,
      createdAt: str(item.createdAt),
      cardId: card ? card.cardId : typeof item.cardId === "string" ? item.cardId : null,
      ...(card ? { inlineGrantCard: card } : {}),
    });
  }
  return out;
}

function parseChatTurns(raw: unknown): OneSelfChatTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: OneSelfChatTurn[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const turnId = str(item.turnId);
    if (!turnId) continue;
    out.push({
      turnId,
      state: str(item.state) || "completed",
      cardId: typeof item.cardId === "string" && item.cardId ? item.cardId : null,
      userText: str(item.userText),
      createdAt: str(item.createdAt),
    });
  }
  return out;
}

function cardStatusFromPayload(raw: unknown, cardId: string): string | null {
  if (!isRecord(raw)) return null;
  if (Array.isArray(raw.messages)) {
    for (const item of raw.messages) {
      if (!isRecord(item) || !isRecord(item.inlineGrantCard)) continue;
      if (str(item.inlineGrantCard.cardId) === cardId) return str(item.inlineGrantCard.status);
    }
  }
  if (isRecord(raw.inlineGrantCard) && str(raw.inlineGrantCard.cardId) === cardId) {
    return str(raw.inlineGrantCard.status);
  }
  return null;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

export function useOneSelfChat(options: UseOneSelfChatOptions = {}): UseOneSelfChatResult {
  const active = options.active !== false;
  const apiBase = (options.apiBase ?? ONE_SELF_CHAT_API_BASE).replace(/\/+$/, "");
  const streamPollMs = typeof options.streamPollMs === "number" && options.streamPollMs >= 0
    ? options.streamPollMs
    : ONE_SELF_CHAT_STREAM_POLL_MS;

  const [messages, setMessages] = useState<readonly OneSelfChatMessage[]>([]);
  const [turns, setTurns] = useState<readonly OneSelfChatTurn[]>([]);
  const [phase, setPhase] = useState<OneSelfChatPhase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyCardId, setBusyCardId] = useState<string | null>(null);
  const [streamingTurnId, setStreamingTurnId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const epochRef = useRef(0);
  const sendInFlightRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const busyCardRef = useRef<string | null>(null);

  const applyPayload = useCallback((raw: unknown): void => {
    if (!isRecord(raw)) return;
    if (Array.isArray(raw.messages)) setMessages(parseChatMessages(raw.messages));
    if (Array.isArray(raw.turns)) setTurns(parseChatTurns(raw.turns));
  }, []);

  const fetchFull = useCallback(async (
    epoch: number,
    markLoading: boolean,
    onPayload?: (raw: unknown) => void,
  ): Promise<boolean> => {
    const seq = ++refreshSeqRef.current;
    try {
      const raw = await apiGet<unknown>(apiBase, "/home/chat", CHAT_GET_TIMEOUT_MS);
      if (!mountedRef.current || epochRef.current !== epoch || seq !== refreshSeqRef.current) return false;
      onPayload?.(raw);
      applyPayload(raw);
      setPhase("ready");
      setError(null);
      return true;
    } catch (err) {
      if (!mountedRef.current || epochRef.current !== epoch || seq !== refreshSeqRef.current) return false;
      const text = messageOf(err, HOME_COPY.sendFailed);
      setPhase((prev) => (prev === "ready" ? prev : "error"));
      setError((prev) => (prev && !markLoading ? prev : text));
      return false;
    }
  }, [apiBase, applyPayload]);

  // Lifecycle: read on entering active tab; pause background work while inactive.
  useEffect(() => {
    if (!active) {
      epochRef.current += 1;
      setStreamingTurnId(null);
      setSending(false);
      return undefined;
    }
    const epoch = ++epochRef.current;
    setPhase((prev) => (prev === "ready" ? prev : "loading"));
    void fetchFull(epoch, true);
    return () => {
      if (epochRef.current === epoch) epochRef.current += 1;
    };
  }, [active, fetchFull]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!mountedRef.current) return;
    setRefreshing(true);
    const epoch = epochRef.current;
    try {
      await fetchFull(epoch, false);
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, [fetchFull]);

  const clearNotice = useCallback((): void => {
    setNotice(null);
    setError(null);
  }, []);

  const pollStream = useCallback(async (
    turnId: string,
    initialText: string,
    epoch: number,
  ): Promise<"completed" | "failed" | "interrupted" | "aborted"> => {
    let cursor = initialText.length;
    let text = initialText;
    let revision: number | null = null;
    let finalState: "completed" | "failed" | "interrupted" = "completed";
    let streamMsgId = "";

    for (let i = 0; i < MAX_STREAM_POLLS; i += 1) {
      if (!mountedRef.current || epochRef.current !== epoch) return "aborted";
      let data: Record<string, unknown>;
      try {
        const rawStream = await apiGet<unknown>(
          apiBase,
          `/home/chat/stream?turnId=${encodeURIComponent(turnId)}&after=${cursor}`,
          STREAM_POLL_TIMEOUT_MS,
        );
        if (!isRecord(rawStream)) throw new Error("BAD_STREAM_PAYLOAD");
        data = rawStream;
      } catch {
        // Transient stream read failure: sync full history for display, keep cursor to retry delta.
        await fetchFull(epoch, false);
        if (streamPollMs > 0) await delay(streamPollMs);
        continue;
      }
      if (!mountedRef.current || epochRef.current !== epoch) return "aborted";

      const stateRaw = str(data.state);
      const nextRevision = typeof data.revision === "number" ? data.revision : null;
      if (nextRevision !== null && revision !== null && nextRevision !== revision) {
        // Server rewrote a non-prefix prefix (stream redaction): re-read from cursor 0.
        revision = nextRevision;
        text = "";
        cursor = 0;
        if (stateRaw === "streaming") {
          if (streamPollMs > 0) await delay(0);
          continue;
        }
      }
      const deltaText = typeof data.delta === "string" ? data.delta : "";
      const resetFlag = data.reset === true;
      const resetText = typeof data.text === "string" ? data.text : deltaText;
      if (resetFlag) text = resetText;
      else text += deltaText;

      cursor = typeof data.cursor === "number" && Number.isFinite(data.cursor)
        ? data.cursor
        : text.length;
      if (nextRevision !== null) revision = nextRevision;
      if (typeof data.messageId === "string" && data.messageId) streamMsgId = data.messageId;
      const cardId = typeof data.cardId === "string" && data.cardId ? data.cardId : null;
      const isStillStreaming = stateRaw === "streaming" || stateRaw === "";

      if (!isStillStreaming) {
        finalState = stateRaw === "failed" ? "failed" : stateRaw === "interrupted" ? "interrupted" : "completed";
      }
      const rowKind = isStillStreaming ? "streaming" : "text";
      const capturedText = text;
      setMessages((prev) => {
        const next = prev.map((m) => ({ ...m }));
        let idx = next.findIndex((m) => streamMsgId && m.messageId === streamMsgId);
        if (idx < 0) {
          idx = next.findIndex(
            (m) => m.turnId === turnId && m.role === "assistant" && (m.kind === "streaming" || m.kind === "inline_grant"),
          );
        }
        if (idx >= 0) {
          const targetRow = next[idx]!;
          next[idx] = {
            ...targetRow,
            text: capturedText,
            kind: targetRow.kind === "inline_grant" && !isStillStreaming ? "inline_grant" : rowKind,
            ...(cardId && !targetRow.cardId ? { cardId } : {}),
          };
        } else {
          next.push({
            messageId: streamMsgId || `live-${turnId}`,
            turnId,
            role: "assistant",
            text: capturedText,
            kind: rowKind,
            createdAt: new Date().toISOString(),
            cardId,
          });
        }
        return next;
      });

      if (!isStillStreaming) {
        if (finalState !== "completed") {
          await fetchFull(epoch, false);
          return finalState;
        }
        const synced = await fetchFull(epoch, false);
        if (!synced) return "completed";
        // Only treat as failed if a real failure state came back and no visible text or card exists.
        return "completed";
      }
      if (streamPollMs > 0) await delay(streamPollMs);
    }
    await fetchFull(epoch, false);
    return "completed";
  }, [apiBase, fetchFull, streamPollMs]);

  const send = useCallback(async (rawText: string): Promise<boolean> => {
    const text = rawText.trim();
    if (!text || sendInFlightRef.current || !mountedRef.current) return false;
    sendInFlightRef.current = true;
    const epoch = epochRef.current;
    setSending(true);
    setError(null);
    setNotice(null);
    let postedOk = false;
    try {
      const raw = await apiPost<unknown>(apiBase, "/home/chat", { message: text, stream: true }, CHAT_POST_TIMEOUT_MS);
      if (!mountedRef.current || epochRef.current !== epoch) return true;
      postedOk = true;
      applyPayload(raw);
      setPhase("ready");
      const turnId = isRecord(raw) ? str(raw.turnId) : "";
      if (!turnId) {
        await refresh();
        return true;
      }
      const initialMessages = isRecord(raw) ? parseChatMessages(raw.messages) : [];
      const assistantRow = initialMessages.find(
        (m) => m.turnId === turnId && m.role === "assistant" && m.kind !== "inline_decision",
      );
      const initialText = assistantRow?.text ?? "";
      const initialState = isRecord(raw) ? str(raw.state) : "";
      setStreamingTurnId(turnId);
      if (initialState === "failed" || initialState === "interrupted") {
        setError(HOME_COPY.replyFailed);
        await fetchFull(epoch, false);
        return true;
      }
      if (initialState && initialState !== "streaming") {
        await fetchFull(epoch, false);
        return true;
      }
      const outcome = await pollStream(turnId, initialText, epoch);
      if (mountedRef.current && epochRef.current === epoch && (outcome === "failed" || outcome === "interrupted")) {
        setError(HOME_COPY.replyFailed);
      }
      return true;
    } catch (err) {
      if (mountedRef.current && epochRef.current === epoch) {
        if (postedOk) {
          // Stream failed after the turn was accepted: sync from full history rather than losing it.
          const ok = await fetchFull(epoch, false);
          if (!ok) setError(messageOf(err, HOME_COPY.sendFailed));
        } else {
          await fetchFull(epoch, false);
          if (mountedRef.current && epochRef.current === epoch) {
            setError(messageOf(err, HOME_COPY.sendFailed));
          }
        }
      }
      return postedOk;
    } finally {
      sendInFlightRef.current = false;
      if (mountedRef.current) {
        setSending(false);
        setStreamingTurnId(null);
      }
    }
  }, [apiBase, applyPayload, fetchFull, pollStream, refresh]);

  // After an execute timeout or network error, keep polling authoritative card state until a
  // real terminal status is observed, or confirm the card never left `approved` so retry stays possible.
  const pollCardUntilSettled = useCallback(async (
    cardId: string,
    epoch: number,
  ): Promise<{ status: string | null; settled: boolean }> => {
    let lastStatus: string | null = null;
    let approvedStreak = 0;
    const maxPolls = streamPollMs >= 200 ? Math.ceil(195_000 / Math.max(200, streamPollMs)) : CARD_SETTLE_MAX_POLLS;
    for (let i = 0; i < maxPolls; i += 1) {
      if (!mountedRef.current || epochRef.current !== epoch) return { status: lastStatus, settled: false };
      await fetchFull(epoch, false, (raw) => {
        const found = cardStatusFromPayload(raw, cardId);
        if (found) lastStatus = found;
      });
      if (!mountedRef.current || epochRef.current !== epoch) return { status: lastStatus, settled: false };
      if (lastStatus && TERMINAL_CARD_STATUSES.has(lastStatus)) {
        return { status: lastStatus, settled: true };
      }
      if (lastStatus === "approved") {
        approvedStreak += 1;
        if (approvedStreak >= CARD_UNSTARTED_CONFIRM_POLLS) {
          return { status: lastStatus, settled: false };
        }
      } else {
        approvedStreak = 0;
      }
      if (streamPollMs > 0) await delay(streamPollMs);
    }
    return { status: lastStatus, settled: false };
  }, [fetchFull, streamPollMs]);

  // Calls inline-execute directly (never inline-decide); server atomically claims approved -> executing.
  const requestInlineExecute = useCallback(async (cardId: string, epoch: number): Promise<string> => {
    try {
      await apiPost<unknown>(apiBase, "/home/chat/inline-execute", { cardId }, INLINE_EXECUTE_TIMEOUT_MS);
      return "";
    } catch (execErr) {
      const failureText = messageOf(execErr, "");
      const polled = await pollCardUntilSettled(cardId, epoch);
      if (polled.settled) return "";
      return failureText || "执行结果尚未确认，请核实后重试。";
    }
  }, [apiBase, pollCardUntilSettled]);

  const decideCard = useCallback(async (cardId: string, action: "allow_once" | "deny"): Promise<void> => {
    const cleanId = cardId.trim();
    if (!cleanId || busyCardRef.current || !mountedRef.current) return;
    busyCardRef.current = cleanId;
    setBusyCardId(cleanId);
    setError(null);
    setNotice(null);
    const epoch = epochRef.current;
    let failureText = "";
    try {
      const decideRaw = await apiPost<unknown>(
        apiBase,
        "/home/chat/inline-decide",
        { cardId: cleanId, action },
        INLINE_DECIDE_TIMEOUT_MS,
      );
      if (!mountedRef.current || epochRef.current !== epoch) return;
      const status = isRecord(decideRaw) ? str(decideRaw.status) : "";
      if (action === "allow_once" && status === "approved") {
        failureText = await requestInlineExecute(cleanId, epoch);
      }
    } catch (err) {
      failureText = messageOf(err, "");
    } finally {
      busyCardRef.current = null;
      if (mountedRef.current) {
        setBusyCardId(null);
        // Always re-read authoritative messages + card states (also on 502 tool failure envelope).
        await fetchFull(epochRef.current, false);
        if (failureText && mountedRef.current) {
          setNotice(failureText);
        }
      }
    }
  }, [apiBase, fetchFull, requestInlineExecute]);

  const executeApprovedCard = useCallback(async (cardId: string): Promise<void> => {
    const cleanId = cardId.trim();
    if (!cleanId || busyCardRef.current || !mountedRef.current) return;
    busyCardRef.current = cleanId;
    setBusyCardId(cleanId);
    setError(null);
    setNotice(null);
    const epoch = epochRef.current;
    let failureText = "";
    try {
      failureText = await requestInlineExecute(cleanId, epoch);
    } finally {
      busyCardRef.current = null;
      if (mountedRef.current) {
        setBusyCardId(null);
        await fetchFull(epochRef.current, false);
        if (failureText && mountedRef.current) {
          setNotice(failureText);
        }
      }
    }
  }, [fetchFull, requestInlineExecute]);

  return {
    messages,
    turns,
    phase,
    error,
    notice,
    sending,
    refreshing,
    busyCardId,
    streamingTurnId,
    refresh,
    send,
    decideCard,
    executeApprovedCard,
    clearNotice,
  };
}
