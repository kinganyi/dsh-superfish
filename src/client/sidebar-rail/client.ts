/**
 * Sidebar Rail HTTP client — standalone fetch wrapper for `/superfish/api/n1/rail/*`.
 * Envelope shape: { ok, data, error }. Non-ok responses become RailRequestError with
 * `status` / `code` attached so the store can tell a 409 optimistic-lock conflict apart.
 */
import type {
  RailAnswerQuestionInput, RailAnswerQuestionResult, RailContextDto, RailContextReceipt,
  RailDecideApprovalInput, RailDecideApprovalResult, RailFunctionListResult, RailInboxResult,
  RailMaterialAuthorizeInput, RailMaterialAuthorizeResult, RailMaterialDetail, RailMaterialKindFilter,
  RailMaterialSearchResult, RailMountedFunctionsResult, RailNoteCreateInput, RailNoteDto, RailNoteListResult,
  RailNotePatch, RailNoteScope, RailNoteSendResult, RailNoteSyncSummary, RailOutcomeFilter,
  RailOutcomeListResult, RailReferenceBasketInput, RailReferenceBasketResult,
} from "../../shared/sidebar-rail-contract.ts";
import { requestSuperfishJson } from "../api.ts";

export class RailRequestError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "RailRequestError";
    this.status = status;
    this.code = code;
  }
}

export interface RailClientOptions {
  /** Full base for rail routes; defaults to `${apiBaseUrl}/n1/rail`. */
  baseUrl?: string;
  /** Base for neighboring n1 routes (projects/sessions/artifacts); defaults to `/superfish/api`. */
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** Annotation row as returned by GET /artifacts/snapshots/:deliveryId (0079). */
export interface RailArtifactAnnotation {
  readonly annotationId: string;
  readonly deliveryId?: string;
  readonly anchor?: unknown;
  readonly body: string;
  readonly verdict?: string;
  readonly verdictNote?: string | null;
  readonly createdAt?: string;
  [key: string]: unknown;
}

export interface RailArtifactSnapshotView {
  readonly snapshot: unknown;
  readonly drift: string;
  readonly annotations: readonly RailArtifactAnnotation[];
}

export interface RailSeatOption {
  readonly sessionUid: string;
  readonly name?: string;
  readonly hostSessionId?: string | null;
}

/** One selectable bound session for the sidebar rail session picker. */
export interface RailSessionOption {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly title: string;
  readonly botName: string | null;
  readonly projectId: string;
  readonly projectName: string;
}

export interface RailClient {
  getContext(sessionUid: string): Promise<RailContextDto>;
  getContextReceipt(sessionUid: string): Promise<RailContextReceipt>;
  listFunctions(): Promise<RailFunctionListResult>;
  mountFunction(functionId: string, input: { sessionUid: string; note?: string }): Promise<RailMountedFunctionsResult>;
  unmountFunction(functionId: string, input: { sessionUid: string }): Promise<RailMountedFunctionsResult>;
  listOutcomes(sessionUid: string, filter: RailOutcomeFilter): Promise<RailOutcomeListResult>;
  listNotes(sessionUid: string, query?: { scope?: RailNoteScope; includeDeleted?: boolean; onlyDeleted?: boolean }): Promise<RailNoteListResult>;
  createNote(input: RailNoteCreateInput): Promise<RailNoteDto>;
  updateNote(noteId: string, input: { baseRevision: number; patch: RailNotePatch }): Promise<RailNoteDto>;
  deleteNote(noteId: string, baseRevision: number): Promise<RailNoteDto>;
  restoreNote(noteId: string, baseRevision: number): Promise<RailNoteDto>;
  sendNote(noteId: string, input: { extraText?: string; requestId?: string; targetSessionUid?: string }): Promise<RailNoteSendResult>;
  syncNotes(sessionUid: string): Promise<RailNoteSyncSummary>;
  searchMaterials(sessionUid: string, query: { query?: string; kind?: RailMaterialKindFilter; limit?: number }): Promise<RailMaterialSearchResult>;
  getMaterialDetail(materialId: string, sessionUid: string): Promise<RailMaterialDetail>;
  authorizeMaterial(materialId: string, input: Omit<RailMaterialAuthorizeInput, "materialId">): Promise<RailMaterialAuthorizeResult>;
  deliverBasket(input: RailReferenceBasketInput): Promise<RailReferenceBasketResult>;
  listInbox(sessionUid: string, scope?: RailNoteScope): Promise<RailInboxResult>;
  answerQuestion(ticketId: string, input: Omit<RailAnswerQuestionInput, "ticketId">): Promise<RailAnswerQuestionResult>;
  decideApproval(approvalId: string, input: Omit<RailDecideApprovalInput, "approvalId">): Promise<RailDecideApprovalResult>;
  getArtifactSnapshot(deliveryId: string): Promise<RailArtifactSnapshotView>;
  captureArtifactSnapshot(deliveryId: string): Promise<unknown>;
  reviewAnnotation(annotationId: string, input: { verdict: "confirmed" | "rejected" | "iterate" | "adopted"; note?: string }): Promise<unknown>;
  listProjectSessions(projectId: string): Promise<readonly RailSeatOption[]>;
}

/** Build a query string from a plain record; skips empty values. Uses URLSearchParams identifiers as data. */
function withQuery(path: string, query: Record<string, string | number | boolean | undefined | null>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

/**
 * The snapshot blob stream URL for <img>/<audio>/<video>. Verified against n1-file-stream:
 * the route is /n1/file?deliveryId=<id>&blob=<sha256> (blob optional), owner-gated.
 */
export function buildSnapshotStreamUrl(deliveryId: string, sha256?: string): string {
  const params = new URLSearchParams();
  params.set("deliveryId", deliveryId);
  if (sha256) params.set("blob", sha256);
  return `/superfish/api/n1/file?${params.toString()}`;
}

import { invalidateSuperfishByMutation, invalidateTags } from "../cache.ts";

export function createRailClient(options: RailClientOptions = {}): RailClient {
  const apiBase = (options.apiBaseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const base = (options.baseUrl ?? `${apiBase}/n1/rail`).replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function send<T>(url: string, method: string, body?: unknown): Promise<T> {
    // Reuse the shared low-level transport; this client keeps its own error subclass and
    // keeps write-after invalidation in the success branch below.
    const result = await requestSuperfishJson<T>(url, {
      baseUrl: "",
      fetchImpl,
      timeoutMs,
      acceptJson: false,
      method,
      headers: { "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!result.ok) {
      switch (result.kind) {
        case "timeout":
        case "aborted":
          throw new RailRequestError("请求超时，请稍后重试");
        case "network":
          throw new RailRequestError("无法连接服务，请检查网络后重试");
        case "invalid_json":
          throw new RailRequestError(`服务返回的内容无法解析（HTTP ${result.status}）`, result.status);
        case "envelope": {
          if (result.missingData) throw new RailRequestError("服务响应缺少数据，请重试", result.status);
          const message = typeof result.envelopeMessage === "string" && result.envelopeMessage.trim()
            ? result.envelopeMessage.trim()
            : `请求失败（HTTP ${result.status}），请稍后重试`;
          throw new RailRequestError(message, result.status, result.envelopeCode);
        }
      }
      throw new RailRequestError("请求失败，请稍后重试");
    }
    // N3 write-after invalidation: rail client uses standalone fetch rather than fetchSuperfish,
    // so successful non-GET writes must invalidate shared N3 path/tag caches explicitly.
    const upperMethod = method.toUpperCase();
    if (upperMethod !== "GET" && upperMethod !== "HEAD") {
      try {
        const parsed = new URL(url, "http://superfish.local");
        const pathOnly = parsed.pathname.replace(/^\/superfish\/api/, "") || parsed.pathname;
        invalidateSuperfishByMutation(pathOnly);
        invalidateTags(["rail"]);
      } catch {
        // Cache invalidation diagnostics must never turn a committed write into a failure.
      }
    }
    return result.data;
  }

  const request = <T>(method: string, path: string, body?: unknown): Promise<T> => send<T>(base + path, method, body);
  const apiRequest = <T>(method: string, path: string, body?: unknown): Promise<T> => send<T>(apiBase + path, method, body);
  const id = (value: string): string => encodeURIComponent(value);

  return {
    getContext: sessionUid => request("GET", withQuery("/context", { sessionUid })),
    getContextReceipt: sessionUid => request("GET", withQuery("/context/receipt", { sessionUid })),
    listFunctions: () => request("GET", "/functions"),
    mountFunction: (functionId, input) => request("POST", `/functions/${id(functionId)}/mount`, input),
    unmountFunction: (functionId, input) => request("POST", `/functions/${id(functionId)}/unmount`, input),
    listOutcomes: (sessionUid, filter) => request("GET", withQuery("/outcomes", { sessionUid, filter })),
    listNotes: (sessionUid, query = {}) => request("GET", withQuery("/notes", {
      sessionUid, scope: query.scope, includeDeleted: query.includeDeleted ? 1 : undefined,
      onlyDeleted: query.onlyDeleted ? 1 : undefined,
    })),
    createNote: async input => (await request<{ note: RailNoteDto }>("POST", "/notes", input)).note,
    updateNote: async (noteId, input) => (await request<{ note: RailNoteDto }>("PATCH", `/notes/${id(noteId)}`, input)).note,
    deleteNote: async (noteId, baseRevision) => (await request<{ note: RailNoteDto }>(
      "DELETE", withQuery(`/notes/${id(noteId)}`, { baseRevision }),
    )).note,
    restoreNote: async (noteId, baseRevision) => (await request<{ note: RailNoteDto }>("POST", `/notes/${id(noteId)}/restore`, { baseRevision })).note,
    sendNote: (noteId, input) => request("POST", `/notes/${id(noteId)}/send`, input),
    syncNotes: sessionUid => request("POST", "/notes/sync", { sessionUid }),
    searchMaterials: (sessionUid, query) => request("GET", withQuery("/materials", {
      sessionUid, query: query.query, kind: query.kind, limit: query.limit,
    })),
    getMaterialDetail: (materialId, sessionUid) => request("GET", withQuery(`/materials/${id(materialId)}`, { sessionUid })),
    authorizeMaterial: (materialId, input) => request("POST", `/materials/${id(materialId)}/authorize`, input),
    deliverBasket: input => request("POST", "/reference-basket/deliver", input),
    listInbox: (sessionUid, scope = "session") => request("GET", withQuery("/inbox", { sessionUid, scope })),
    answerQuestion: (ticketId, input) => request("POST", `/inbox/questions/${id(ticketId)}/answer`, input),
    decideApproval: (approvalId, input) => request("POST", `/inbox/approvals/${id(approvalId)}/decide`, input),
    getArtifactSnapshot: deliveryId => apiRequest("GET", `/n1/artifacts/snapshots/${id(deliveryId)}`),
    captureArtifactSnapshot: async deliveryId => {
      const data = await apiRequest<{ snapshot: unknown }>("POST", "/n1/artifacts/snapshots", { deliveryId });
      return data.snapshot;
    },
    reviewAnnotation: (annotationId, input) => apiRequest("POST", `/n1/artifacts/annotations/${id(annotationId)}/review`, input),
    listProjectSessions: async projectId => {
      const data = await apiRequest<unknown>("GET", `/n1/projects/${id(projectId)}/sessions`);
      const rows = Array.isArray(data) ? data : Array.isArray((data as { items?: unknown })?.items) ? (data as { items: unknown[] }).items : [];
      return rows.filter((row): row is RailSeatOption => row !== null && typeof row === "object" && typeof (row as RailSeatOption).sessionUid === "string");
    },
  };
}

async function readApiData<T>(fetchImpl: typeof fetch, url: string): Promise<T> {
  const result = await requestSuperfishJson<T>(url, {
    baseUrl: "",
    fetchImpl,
    timeoutMs: null,
    acceptJson: false,
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });
  if (result.ok) return result.data;
  if (result.kind === "envelope") {
    // Legacy reader treats an `ok: true` envelope without `data` as an empty payload.
    if (result.missingData) return undefined as T;
    const serverMsg = typeof result.envelopeMessage === "string" ? result.envelopeMessage.trim() : "";
    throw new RailRequestError(serverMsg || "读取会话列表失败", result.status, result.envelopeCode);
  }
  if (result.kind === "invalid_json") {
    throw new RailRequestError(`服务返回的内容无法解析（HTTP ${result.status}）`, result.status);
  }
  if (result.kind === "timeout" || result.kind === "aborted") {
    throw new RailRequestError("请求超时，请稍后重试");
  }
  throw new RailRequestError("无法连接服务，请检查网络后重试");
}

/**
 * Map a host session id (what DSH's sidebar seat receives as `sessionId`) to the rail
 * sessionUid. Rail APIs only accept session_uid, so walk the n1 project session bindings.
 */
export async function findRailSessionUidByHostSession(
  hostSessionId: string,
  options: { apiBaseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<string | null> {
  const apiBase = (options.apiBaseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  try {
    const projects = await readApiData<unknown>(fetchImpl, `${apiBase}/n1/projects`);
    const list = Array.isArray(projects) ? projects : [];
    for (const project of list) {
      const pid = project !== null && typeof project === "object" ? (project as { id?: unknown }).id : undefined;
      if (typeof pid !== "string" || !pid) continue;
      try {
        const rows = await readApiData<unknown>(fetchImpl, `${apiBase}/n1/projects/${encodeURIComponent(pid)}/sessions`);
        const sessions = sessionRowsOf(rows);
        for (const row of sessions) {
          const hit = row !== null && typeof row === "object" ? (row as { hostSessionId?: unknown; sessionUid?: unknown }) : null;
          if (hit && hit.hostSessionId === hostSessionId && typeof hit.sessionUid === "string") return hit.sessionUid;
        }
      } catch {
        // Skip an unreadable project's session list and keep searching remaining projects.
      }
    }
  } catch {
    return null;
  }
  return null;
}

function sessionRowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  const items = value !== null && typeof value === "object" ? (value as { items?: unknown }).items : undefined;
  return Array.isArray(items) ? items : [];
}

/**
 * List every bound session of every non-archived project for the sidebar rail picker.
 * Uses the real n1 project endpoints: GET /n1/projects then GET /n1/projects/:id/sessions.
 * A single project read failure is skipped so it cannot blank the whole list.
 * Duplicate sessionUid rows are kept once (first occurrence wins).
 */
export async function listBoundRailSessions(
  options: { apiBaseUrl?: string; fetchImpl?: typeof fetch } = {},
): Promise<RailSessionOption[]> {
  const apiBase = (options.apiBaseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const fetchImpl: typeof fetch = options.fetchImpl ?? fetch;
  const projects = await readApiData<unknown>(fetchImpl, `${apiBase}/n1/projects`);
  const list = sessionRowsOf(projects);
  const result: RailSessionOption[] = [];
  const seen = new Set<string>();
  for (const project of list) {
    if (project === null || typeof project !== "object") continue;
    const summary = project as { id?: unknown; name?: unknown; archived?: unknown };
    if (summary.archived === true) continue;
    const projectId = typeof summary.id === "string" ? summary.id : "";
    if (!projectId) continue;
    const projectName = typeof summary.name === "string" ? summary.name : "";
    try {
      const rows = await readApiData<unknown>(fetchImpl, `${apiBase}/n1/projects/${encodeURIComponent(projectId)}/sessions`);
      for (const row of sessionRowsOf(rows)) {
        if (row === null || typeof row !== "object") continue;
        const binding = row as { sessionUid?: unknown; hostSessionId?: unknown; name?: unknown; botName?: unknown; status?: unknown; archived?: unknown };
        if (binding.status === "archived" || binding.archived === true) continue;
        if (typeof binding.sessionUid !== "string" || !binding.sessionUid) continue;
        if (seen.has(binding.sessionUid)) continue;
        seen.add(binding.sessionUid);
        result.push({
          sessionUid: binding.sessionUid,
          hostSessionId: typeof binding.hostSessionId === "string" ? binding.hostSessionId : "",
          // GET /n1/projects/:id/sessions returns N1SessionBinding rows whose title field is `name`.
          title: typeof binding.name === "string" ? binding.name : "",
          botName: typeof binding.botName === "string" ? binding.botName : null,
          projectId,
          projectName,
        });
      }
    } catch {
      // Skip this project's unreadable session list; other projects stay selectable.
    }
  }
  return result;
}
