/**
 * Thin transport for the existing corpus backfill + analysis auto-run endpoints.
 *
 * Every call reuses the shared SuperFish JSON transport and the real `/superfish/api`
 * routes; nothing here spawns a second state machine or calls localhost over HTTP.
 */
import {
  jsonRequestInit,
  requestSuperfishJson,
  type AnalysisAutoRunListDto,
  type AnalysisAutoRunStateDto,
  type AnalysisOverviewDto,
  type CorpusBackfillTriggerResultDto,
  type CorpusStorageOverviewDto,
  type FetchResult,
} from "../../api.ts";

const DEFAULT_API_BASE = "/superfish/api";
const FIRST_RUN_GATE_PATH = "/onboarding/phase1/first-run-gate";
const FIRST_RUN_GATE_ALLOW_PATH = `${FIRST_RUN_GATE_PATH}/allow`;
/** Mirrors host domain `FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask`. */
const START_TASK_TRIGGER = "onboarding.start_task";

export function normalizeCorpusTriageApiBase(apiBase?: string): string {
  let base = typeof apiBase === "string" ? apiBase.trim() : "";
  if (!base) return DEFAULT_API_BASE;
  base = base.replace(/\/+$/, "");
  if (base.toLowerCase().endsWith("/v3")) base = base.slice(0, -3);
  base = base.replace(/\/+$/, "");
  return base || DEFAULT_API_BASE;
}

async function requestJson<T>(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<FetchResult<T>> {
  const res = await requestSuperfishJson<T>(path, {
    ...(init ?? {}),
    baseUrl,
  });
  if (res.ok) {
    return { ok: true, data: res.data, durationMs: res.durationMs, ts: res.ts };
  }
  return { ok: false, code: res.code, message: res.message };
}

export interface CorpusTriageApi {
  readonly getCorpusOverview: () => Promise<FetchResult<CorpusStorageOverviewDto>>;
  readonly triggerBackfill: () => Promise<FetchResult<CorpusBackfillTriggerResultDto>>;
  readonly getAutoRun: () => Promise<FetchResult<AnalysisAutoRunListDto>>;
  readonly startAutoRun: () => Promise<FetchResult<AnalysisAutoRunStateDto>>;
  readonly stopAutoRun: () => Promise<FetchResult<AnalysisAutoRunStateDto>>;
  readonly getAnalysisOverview: () => Promise<FetchResult<AnalysisOverviewDto>>;
}

export function createCorpusTriageApi(apiBase?: string): CorpusTriageApi {
  const baseUrl = normalizeCorpusTriageApiBase(apiBase);
  return {
    getCorpusOverview: () => requestJson(baseUrl, "/corpus/overview"),
    triggerBackfill: () =>
      requestJson(baseUrl, "/corpus/backfill/trigger", jsonRequestInit({})),
    getAutoRun: () => requestJson(baseUrl, "/analysis/auto-run"),
    startAutoRun: async () => {
      const gate = await requestJson<{ readonly pending?: unknown }>(baseUrl, FIRST_RUN_GATE_PATH);
      // Fail closed: if the gate state cannot be confirmed (request failure, malformed / missing
      // pending boolean), never POST /analysis/auto-run. Only an explicit `pending: false` or a
      // confirmed `pending: true` released through /allow may proceed.
      if (!gate.ok || typeof gate.data?.pending !== "boolean") {
        return {
          ok: false,
          code: "FIRST_RUN_GATE_CHECK_FAILED",
          message: "无法确认首启后台开关状态，未启动模型粗筛，请稍后重试。",
        };
      }
      if (gate.data.pending) {
        const allowed = await requestJson<unknown>(
          baseUrl,
          FIRST_RUN_GATE_ALLOW_PATH,
          jsonRequestInit({ trigger: START_TASK_TRIGGER }),
        );
        if (!allowed.ok) {
          return { ok: false, code: allowed.code, message: allowed.message };
        }
      }
      return requestJson(
        baseUrl,
        "/analysis/auto-run",
        jsonRequestInit({
          action: "start",
          groupKind: "corpus_triage",
          order: "newest",
          includeSubagents: false,
        }),
      );
    },
    stopAutoRun: () =>
      requestJson(
        baseUrl,
        "/analysis/auto-run",
        jsonRequestInit({
          action: "stop",
          groupKind: "corpus_triage",
        }),
      ),
    getAnalysisOverview: () => requestJson(baseUrl, "/analysis/overview"),
  };
}
