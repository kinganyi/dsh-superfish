/**
 * 样板 1 前端 API 客户端：全部走真实 `fetch`（`cache: 'no-store'`，无模块级 SWR 缓存），
 * 每次写操作后直接消费响应对象更新本地状态，保证「写后零陈旧」。
 */
import {
  DEFAULT_SAMPLE1_API_BASE,
  DEFAULT_SAMPLE1_PROJECT_KEY,
  type Annotation,
  type AnnotationKind,
  type AssetDirEntry,
  type AssetEditResponse,
  type CompareSummary,
  type DeliveryDetail,
  type KrCard,
  type KrDecisionResponse,
  type KrVersion,
  type ProjectOverview,
  type RegionBox,
  type SaveToLibraryResponse,
} from "./types.ts";

export const API_PREFIX = DEFAULT_SAMPLE1_API_BASE;

export class DeliveryApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = "DeliveryApiError";
    this.code = code;
    this.status = status;
  }
}

interface EnvelopeLike<T> {
  ok?: boolean;
  data?: T | null;
  error?: { code?: string; message?: string } | null;
}

function normalizeBase(apiBase?: string): string {
  const raw = (apiBase ?? DEFAULT_SAMPLE1_API_BASE).trim() || DEFAULT_SAMPLE1_API_BASE;
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

export interface DeliveryApi {
  readonly baseUrl: string;
  getProjectOverview(projectKey?: string, signal?: AbortSignal): Promise<ProjectOverview>;
  assignStream(input: { sessionUid: string; targetStreamId: string }): Promise<{ sessionUid: string; streamId: string }>;
  getKrDetail(krId: string, versionId?: string, signal?: AbortSignal): Promise<DeliveryDetail>;
  getAnnotations(krId: string, versionId?: string, signal?: AbortSignal): Promise<{ items: Annotation[] }>;
  createAnnotation(input: {
    krId: string;
    versionId: string;
    kind: AnnotationKind;
    startSec?: number;
    endSec?: number;
    region?: RegionBox;
    sheet?: string;
    cell?: string;
    body: string;
    mentions?: string[];
  }): Promise<{ annotation: Annotation; annotationCount: number }>;
  simulateVersion(input: { krId: string; versionLabel?: string }): Promise<{ version: KrVersion; compare: CompareSummary }>;
  postVerdict(input: {
    annotationId: string;
    verdict: "confirmed" | "rejected";
    note?: string;
  }): Promise<{ annotation: Annotation }>;
  postDecision(input: {
    krId: string;
    decision: "accept" | "reject" | "iterate";
    reason?: string;
  }): Promise<KrDecisionResponse>;
  getAssetDirectory(projectKey?: string, signal?: AbortSignal): Promise<{ items: AssetDirEntry[] }>;
  editAsset(input: { entryId: string; content: string }): Promise<AssetEditResponse>;
  saveToLibrary(input: { krId: string; folder: string; tags: string[] }): Promise<SaveToLibraryResponse>;
  removeKr(krId: string): Promise<{ removed: boolean; krId: string }>;
  getRecentlyRemoved(projectKey?: string, signal?: AbortSignal): Promise<{ items: KrCard[] }>;
  restoreKr(krId: string): Promise<{ restored: boolean; kr: KrCard }>;
}

export function createDeliveryApi(apiBase?: string): DeliveryApi {
  const base = normalizeBase(apiBase);

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {
      accept: "application/json",
      ...((init?.headers as Record<string, string> | undefined) ?? {}),
    };
    if (init?.body !== undefined && !("content-type" in Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])))) {
      headers["content-type"] = "application/json";
    }
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        ...init,
        method,
        cache: "no-store",
        headers,
      });
    } catch (err) {
      throw new DeliveryApiError("NETWORK_UNREACHABLE", err instanceof Error ? err.message : "网络请求未送达");
    }

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new DeliveryApiError(`HTTP_${res.status}`, "服务响应不是有效的 JSON 数据", res.status);
      }
    }

    if (parsed && typeof parsed === "object" && ("ok" in parsed || "data" in parsed)) {
      const env = parsed as EnvelopeLike<T>;
      if (res.ok && env.ok !== false && env.data !== undefined && env.data !== null) {
        return env.data;
      }
      if (res.ok && env.ok === true && env.data === null) {
        return env.data as T;
      }
      throw new DeliveryApiError(
        env.error?.code ?? `HTTP_${res.status}`,
        env.error?.message ?? `请求未完成（HTTP ${res.status}）`,
        res.status,
      );
    }

    if (!res.ok) {
      throw new DeliveryApiError(`HTTP_${res.status}`, `请求失败（HTTP ${res.status}）`, res.status);
    }
    return parsed as T;
  }

  const post = <T>(path: string, body: unknown): Promise<T> =>
    request<T>(path, { method: "POST", body: JSON.stringify(body) });

  return {
    baseUrl: base,
    getProjectOverview(projectKey = DEFAULT_SAMPLE1_PROJECT_KEY, signal) {
      return request<ProjectOverview>(`/project-overview?projectKey=${encodeURIComponent(projectKey)}`, { signal });
    },
    assignStream(input) {
      return post("/sessions/assign-stream", input);
    },
    getKrDetail(krId, versionId, signal) {
      const q = new URLSearchParams({ krId });
      if (versionId) q.set("versionId", versionId);
      return request<DeliveryDetail>(`/kr-detail?${q.toString()}`, { signal });
    },
    getAnnotations(krId, versionId, signal) {
      const q = new URLSearchParams({ krId });
      if (versionId) q.set("versionId", versionId);
      return request<{ items: Annotation[] }>(`/kr-annotations?${q.toString()}`, { signal });
    },
    createAnnotation(input) {
      return post("/kr-annotations", input);
    },
    simulateVersion(input) {
      return post("/kr-versions/simulate", input);
    },
    postVerdict(input) {
      return post("/kr-annotations/verdict", input);
    },
    async postDecision(input) {
      const result = await post<KrDecisionResponse & { krId?: string }>("/kr-decision", input);
      const status = result?.kr?.status;
      const matches = input.decision === "accept" ? status === "accepted"
        : input.decision === "reject" ? status === "rejected"
        : status === "pending_acceptance" || status === "delivered";
      if (!matches || (result.krId !== undefined && result.krId !== input.krId)
        || (result.kr.krId !== undefined && result.kr.krId !== input.krId)) {
        throw new DeliveryApiError("DECISION_RESULT_INVALID", "返回的成果或状态不符，请刷新后核实");
      }
      const receipt = result.deliveryReceipt;
      if (receipt !== undefined && (!receipt || typeof receipt.queued !== "boolean"
        || typeof receipt.deliveryState !== "string" || !receipt.deliveryState.trim()
        || typeof receipt.message !== "string" || !receipt.message.trim()
        || (!receipt.queued && ["host_queued", "queued"].includes(receipt.deliveryState)))) {
        const { deliveryReceipt: _invalid, ...withoutReceipt } = result;
        return withoutReceipt;
      }
      return result;
    },
    getAssetDirectory(projectKey = DEFAULT_SAMPLE1_PROJECT_KEY, signal) {
      return request<{ items: AssetDirEntry[] }>(
        `/asset-directory?projectKey=${encodeURIComponent(projectKey)}`,
        { signal },
      );
    },
    editAsset(input) {
      return post("/asset-edit", input);
    },
    saveToLibrary(input) {
      return post("/kr-save-to-library", input);
    },
    removeKr(krId) {
      return post("/kr-remove", { krId });
    },
    getRecentlyRemoved(projectKey = DEFAULT_SAMPLE1_PROJECT_KEY, signal) {
      return request<{ items: KrCard[] }>(
        `/kr-recently-removed?projectKey=${encodeURIComponent(projectKey)}`,
        { signal },
      );
    },
    restoreKr(krId) {
      return post("/kr-restore", { krId });
    },
  };
}
