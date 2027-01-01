/**
 * 顶栏「暖金成长邀约」真实计数 hook（`src/client/home/growth/pendingEvolution.ts`）。
 *
 * 数据源（接口字典核实）：
 * - 真实待办总数 = `GET /superfish/api/overview` → `data.counts.pendingDecisions`
 *   （全部未决提案 + 全部待批审批；**不是** inbox.ready 的数组长度，inbox 有 SQL LIMIT 截断）；
 * - 最新待拍板提案 id = `GET /superfish/api/evolution/inbox` → `ready[0].proposalId`
 *   （仅当 count > 0 时才请求；count === 0 直接 `latestProposalId: null`，不多发请求）。
 * - 口径说明（PM 20:56 补充勘误 §5.1 + R2-NEW-3）：`counts.pendingDecisions` 含全部未决（含已暂缓 brewing /
 *   rateLimited / 仅待批审批），所以 `count > 0` 且 `latestProposalId === null` 是正常状态
 *   （待办都在暂缓里或只有审批）。此时顶栏暖金印记点击应跳「超级肥鱼 → 她的成长 → 成长舞台」默认列表：
 *   壳请传 `navigate({ type: "proposal", proposalId: "" })`（`navigator.ts` 中 `proposalId: string` 必填，
 *   空串表示不定位具体提案），或传 `HomeNavTarget { subTab: "growth", growthView: "stage", seq }`；
 *   `SheHomePage` 对空 proposalId 落成长舞台默认列表、不设 focus、不报「未找到」。
 *   只有 `latestProposalId` 非空时才带该 id 精确定位。
 *
 * 轮询间隔 45 秒（≥30 秒）；`enabled === false` 不请求不轮询；页面隐藏时跳过本轮；
 * 卸载 / enabled 变 false 时清掉定时器并 abort 在途请求；失败保留上一次有效值（初始失败为 0/null）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchSuperfish, type EvolutionInboxDto, type OverviewDto } from "../../api.ts";

export interface PendingEvolutionSummary {
  readonly count: number;
  readonly latestProposalId: string | null;
  readonly refresh: () => void;
}

/** 默认轮询间隔：45 秒（契约要求 ≥30 秒）。 */
export const PENDING_EVOLUTION_POLL_MS = 45_000;

interface SummaryState {
  readonly count: number;
  readonly latestProposalId: string | null;
}

const INITIAL_STATE: SummaryState = { count: 0, latestProposalId: null };

function readPendingCount(overview: OverviewDto | null | undefined): number {
  const raw = overview?.counts?.pendingDecisions;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
  return Math.floor(raw);
}

export function usePendingEvolutionSummary(enabled = true): PendingEvolutionSummary {
  const [state, setState] = useState<SummaryState>(INITIAL_STATE);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const run = useCallback(async (): Promise<void> => {
    if (!enabledRef.current) return;
    if (typeof document !== "undefined" && document.hidden) return;
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    abortRef.current?.abort();
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    abortRef.current = controller;
    try {
      const ov = await fetchSuperfish<OverviewDto>(
        "/overview",
        controller ? { signal: controller.signal, timeoutMs: 12_000 } : { timeoutMs: 12_000 },
      );
      if (!mountedRef.current || seq !== seqRef.current || !enabledRef.current) return;
      if (!ov.ok) return; // 保留上一次有效值
      const count = readPendingCount(ov.data);
      if (count <= 0) {
        if (mountedRef.current && seq === seqRef.current) setState(INITIAL_STATE);
        return;
      }
      const inbox = await fetchSuperfish<EvolutionInboxDto>(
        "/evolution/inbox",
        controller ? { signal: controller.signal, timeoutMs: 12_000 } : { timeoutMs: 12_000 },
      );
      if (!mountedRef.current || seq !== seqRef.current || !enabledRef.current) return;
      if (inbox.ok) {
        const first = Array.isArray(inbox.data?.ready) ? inbox.data.ready[0] : undefined;
        const latestProposalId =
          first && typeof first.proposalId === "string" && first.proposalId.trim() ? first.proposalId : null;
        setState({ count, latestProposalId });
      } else {
        setState((prev) => ({
          count,
          latestProposalId: prev.count === count ? prev.latestProposalId : null,
        }));
      }
    } catch {
      // 网络异常/TIMEOUT/ABORT：保留上一次已知有效值，不闪假计数
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const schedule = (): void => {
      if (stopped) return;
      clearTimer();
      timer = setTimeout(() => {
        timer = null;
        if (stopped || !enabledRef.current) return;
        if (typeof document !== "undefined" && document.hidden) {
          schedule();
          return;
        }
        void run().finally(() => {
          if (!stopped) schedule();
        });
      }, PENDING_EVOLUTION_POLL_MS);
    };
    const onVisibility = (): void => {
      if (stopped || !enabledRef.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      clearTimer();
      void run().finally(() => {
        if (!stopped) schedule();
      });
    };
    void run().finally(() => {
      if (!stopped) schedule();
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    return () => {
      stopped = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      mountedRef.current = false;
    };
  }, [enabled, run]);

  const refresh = useCallback((): void => {
    if (!enabledRef.current) return;
    void run();
  }, [run]);

  return { count: state.count, latestProposalId: state.latestProposalId, refresh };
}
