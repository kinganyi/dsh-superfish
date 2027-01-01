/**
 * Shared `/superfish/api/library` client for the 3.0 library-core data layer.
 * Envelope shape: { ok, data, error }. Non-ok responses become LibraryRequestError with
 * `status` / `code` attached so callers can tell a 409 conflict apart from a transport failure.
 */
import type { LibraryMutation, LibrarySnapshot } from "../../domain/library.ts";
import { requestSuperfishJson } from "../api.ts";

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

export function createLibraryClient(options: LibraryClientOptions = {}): LibraryClient {
  const apiBase = (options.apiBaseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function send<T>(path: string, method: string, body?: unknown): Promise<T> {
    // Reuse the shared low-level transport; this client keeps its own error subclass and
    // does not participate in SWR/tag cache invalidation (its store owns its snapshot).
    const result = await requestSuperfishJson<T>(path, {
      baseUrl: apiBase,
      fetchImpl,
      timeoutMs,
      acceptJson: false,
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (result.ok) return result.data;
    switch (result.kind) {
      case "timeout":
      case "aborted":
        throw new LibraryRequestError("请求超时，请稍后重试");
      case "network":
        throw new LibraryRequestError("无法连接服务，请检查网络后重试");
      case "invalid_json":
        throw new LibraryRequestError(`服务返回的内容无法解析（HTTP ${result.status}）`, result.status);
      case "envelope": {
        if (result.missingData) throw new LibraryRequestError("服务响应缺少数据，请重试", result.status);
        const message = typeof result.envelopeMessage === "string" && result.envelopeMessage.trim()
          ? result.envelopeMessage.trim()
          : `请求失败（HTTP ${result.status}），请稍后重试`;
        throw new LibraryRequestError(message, result.status, result.envelopeCode);
      }
    }
    throw new LibraryRequestError("请求失败，请稍后重试");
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
