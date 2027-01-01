/**
 * Minimal fetch transport for Sample 3 `/superfish/api/v3` endpoints.
 * Uses global `fetch` directly (mockable in jsdom suites), unwraps `{ ok, data, error }`,
 * never throws on non-JSON bodies without context, and never touches Node/host imports.
 */
import { DEFAULT_API_BASE } from "./types.ts";

export function resolveApiBase(apiBase?: string): string {
  const base = (apiBase ?? DEFAULT_API_BASE).trim();
  return (base.length > 0 ? base : DEFAULT_API_BASE).replace(/\/+$/, "");
}

export function apiUrl(apiBase: string | undefined, path: string): string {
  const base = resolveApiBase(apiBase);
  const rel = path.startsWith("/") ? path : `/${path}`;
  return `${base}${rel}`;
}

export class SampleApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code = "REQUEST_FAILED", status = 0) {
    super(message);
    this.name = "SampleApiError";
    this.code = code;
    this.status = status;
  }
}

async function requestJson<T>(
  url: string,
  method: "GET" | "POST",
  body?: unknown,
  timeoutMs = 12_000,
): Promise<T> {
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller !== null
    ? setTimeout(() => {
        try {
          controller.abort();
        } catch {
          // Ignore abort failure.
        }
      }, timeoutMs)
    : null;
  try {
    const init: RequestInit = {
      method,
      cache: "no-store",
      credentials: "same-origin",
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller?.signal,
    };
    const res = await fetch(url, init);
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    const record = parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : null;
    if (!res.ok || record?.["ok"] === false) {
      const errObj = record?.["error"];
      const errMsg = errObj !== null && typeof errObj === "object"
        ? String((errObj as Record<string, unknown>)["message"] ?? "")
        : "";
      const errCode = errObj !== null && typeof errObj === "object"
        ? String((errObj as Record<string, unknown>)["code"] ?? "REQUEST_FAILED")
        : "REQUEST_FAILED";
      throw new SampleApiError(errMsg || `请求未完成（${String(res.status)}）`, errCode, res.status);
    }
    if (record !== null && "data" in record && ("ok" in record || "error" in record)) {
      return record["data"] as T;
    }
    return parsed as T;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function apiGet<T>(apiBase: string | undefined, path: string, timeoutMs?: number): Promise<T> {
  return requestJson<T>(apiUrl(apiBase, path), "GET", undefined, timeoutMs);
}

export function apiPost<T>(apiBase: string | undefined, path: string, body: unknown, timeoutMs?: number): Promise<T> {
  return requestJson<T>(apiUrl(apiBase, path), "POST", body, timeoutMs);
}

/** Human-readable safe text (never renders raw JSON object blobs). */
export function safeHumanText(value: unknown, fallback = ""): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        return fallback || "查看详情说明";
      }
    } catch {
      // Not strict JSON — treat as plain text.
    }
  }
  return value;
}
