/**
 * Browser-side API client for `/superfish/api/*`.
 * Zero stale cache retention: every call sends `cache: 'no-store'` and returns fresh host truth.
 */

export interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export interface DbHealthDto {
  readonly db: "control" | "memory" | "corpus";
  readonly ok: boolean;
  readonly version: number;
  readonly migrationsApplied: number;
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly detail: string;
}

export interface HealthDto {
  readonly ok: boolean;
  readonly edition: string;
  readonly dataDir: string;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hostServices: ReadonlyArray<{ readonly name: string; readonly present: boolean }>;
  readonly toolsProbe: {
    readonly state: "ok" | "unavailable" | "error";
    readonly count: number;
    readonly reason: string | null;
  };
}

export interface OverviewDto {
  readonly schemaEdition: string;
  readonly dataDir: string;
  readonly flagshipBot: { readonly botId: string; readonly name: string } | null;
  readonly counts: {
    readonly projects: number;
    readonly streams: number;
    readonly docs: number;
    readonly bots: number;
    readonly functions: number;
    readonly functionSteps: number;
    readonly functionCases: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly events: number;
    readonly audits: number;
    readonly memories: number;
    readonly vaultDocs: number;
    readonly vaultBrokenLinks: number;
    readonly readyDecisions: number;
    readonly brewingDecisions: number;
    readonly executors: number;
  };
}

export interface DoctorDto {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hashCaliber: {
    readonly ok: boolean;
    readonly contentVectorOk: boolean;
    readonly bodyVectorOk: boolean;
  };
  readonly eventChain: {
    readonly ok: boolean;
    readonly total: number;
    readonly verified: number;
    readonly headSeq: number;
    readonly firstBrokenSeq: number | null;
    readonly reason: string | null;
  };
  readonly etlReceiptPresent: boolean;
  readonly notes: readonly string[];
}

export type FetchResult<T> =
  | { readonly ok: true; readonly data: T; readonly durationMs: number; readonly ts: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

export async function fetchSuperfish<T>(
  path: string,
  init?: RequestInit,
): Promise<FetchResult<T>> {
  try {
    const res = await fetch(`/superfish/api${path}`, {
      ...init,
      cache: "no-store",
      headers: {
        accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: ApiEnvelope<T>;
    try {
      parsed = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      return {
        ok: false,
        code: `HTTP_${res.status}`,
        message: `非 JSON 响应 (HTTP ${res.status})`,
      };
    }
    if (!res.ok || !parsed.ok || parsed.data === null) {
      return {
        ok: false,
        code: parsed.error?.code ?? `HTTP_${res.status}`,
        message: parsed.error?.message ?? `请求失败 (HTTP ${res.status})`,
      };
    }
    return {
      ok: true,
      data: parsed.data,
      durationMs: parsed.meta?.durationMs ?? 0,
      ts: parsed.meta?.ts ?? "",
    };
  } catch (err) {
    return {
      ok: false,
      code: "NETWORK_UNREACHABLE",
      message: err instanceof Error ? err.message : "无法连接到 SuperFish 宿主接口",
    };
  }
}
