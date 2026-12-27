/**
 * Shared `/superfish/api/library` client for the 3.0 library-core data layer.
 * Envelope shape: { ok, data, error }. Non-ok responses become LibraryRequestError with
 * `status` / `code` attached so callers can tell a 409 conflict apart from a transport failure.
 */
import type { LibraryMutation, LibrarySnapshot } from "../../domain/library.ts";

export class LibraryRequestError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "LibraryRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface LibrarySourceText {
  readonly title: string;
  readonly text: string;
  readonly truncated: boolean;
}

export interface LibraryAuthorizeResult {
  readonly ok: boolean;
  readonly message: string;
  readonly credentialExposed: false;
}

export interface LibraryClient {
  snapshot(projectId?: string): Promise<LibrarySnapshot>;
  mutate(body: LibraryMutation): Promise<{ saved: true; id: string }>;
  source(id: string): Promise<LibrarySourceText>;
  authorizeForSession(materialId: string, sessionUid: string): Promise<LibraryAuthorizeResult>;
}

export interface LibraryClientOptions {
  /** Base for the `/superfish/api` routes; defaults to `/superfish/api`. */
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type Envelope<T> = { ok: boolean; data: T; error: { code: string; message: string } | null };

export function createLibraryClient(options: LibraryClientOptions = {}): LibraryClient {
  const apiBase = (options.apiBaseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function send<T>(path: string, method: string, body?: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(apiBase + path, {
          method,
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
      } catch {
        throw new LibraryRequestError(controller.signal.aborted ? "请求超时，请稍后重试" : "无法连接服务，请检查网络后重试");
      }
      let payload: Envelope<T> | null = null;
      try {
        payload = await response.json() as Envelope<T>;
      } catch {
        throw new LibraryRequestError(`服务返回的内容无法解析（HTTP ${response.status}）`, response.status);
      }
      if (!response.ok || payload?.ok !== true) {
        const message = typeof payload?.error?.message === "string" && payload.error.message.trim()
          ? payload.error.message.trim()
          : `请求失败（HTTP ${response.status}），请稍后重试`;
        throw new LibraryRequestError(message, response.status, payload?.error?.code);
      }
      if (!payload || !("data" in payload)) throw new LibraryRequestError("服务响应缺少数据，请重试", response.status);
      return payload.data;
    } finally {
      clearTimeout(timer);
    }
  }

  const id = (value: string): string => encodeURIComponent(value);

  return {
    snapshot: projectId => send<LibrarySnapshot>(projectId ? `/library?projectId=${id(projectId)}` : "/library", "GET"),
    mutate: body => send<{ saved: true; id: string }>("/library", "POST", body),
    source: sourceId => send<LibrarySourceText>(`/library/source?id=${id(sourceId)}`, "GET"),
    authorizeForSession: (materialId, sessionUid) =>
      send<LibraryAuthorizeResult>(`/n1/rail/materials/${id(materialId)}/authorize`, "POST", { sessionUid, scope: "session" }),
  };
}

/** Lazy default client so importing this module in a non-DOM test never touches `fetch`. */
let defaultClient: LibraryClient | null = null;
export function defaultLibraryClient(): LibraryClient {
  if (defaultClient === null) defaultClient = createLibraryClient();
  return defaultClient;
}
