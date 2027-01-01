import type {
  BotPageApiClient,
  KnowledgeApiClient,
  N1DeviceGroup,
  StageN1ProjectApiClient,
} from "../../shared/stage-n1-contracts.ts";
import {
  invalidateTags,
  onCacheInvalidated,
  readSuperfishTaggedCache,
  refreshSuperfishTaggedCache,
  superfishTaggedCacheKeys,
} from "../cache.ts";
import {
  stageN1ReadTags,
  stageN1WriteInvalidationTags,
  type StageN1TagContext,
} from "../cache-tags.ts";
import { requestSuperfishJson } from "../api.ts";

export { invalidateTags, onCacheInvalidated } from "../cache.ts";
export type { SuperfishCacheInvalidatedDetail } from "../cache.ts";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** R-08：真实重新探测（驻点设备 + 本机 CLI 执行器）后的只读结果摘要。 */
export interface N1ConnectionRefreshReport {
  readonly devices: readonly {
    readonly deviceId: string;
    readonly label: string;
    readonly ready: boolean;
    readonly status: string;
    readonly detail?: string;
  }[];
  readonly executors: readonly {
    readonly executorId: string;
    readonly kind: string;
    readonly ready: boolean;
    readonly status: string;
    readonly detail?: string;
  }[];
  readonly errors: readonly string[];
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : "未知错误";
}

const project = (id: string) => `/projects/${encodeURIComponent(id)}`;
const session = (pid: string, uid: string) => `${project(pid)}/sessions/${encodeURIComponent(uid)}`;
const outcome = (id: string) => `/outcomes/${encodeURIComponent(id)}`;
const item = (id: string) => `/knowledge/items/${encodeURIComponent(id)}`;
const bot = (id: string) => `/bots/${encodeURIComponent(id)}`;

let stageN1ClientSequence = 0;

/**
 * Explicit refresh channel for the stage-n1 tag cache: drop every cached read
 * whose URL path equals (or, with a query, starts with) the given path.
 * `path` is the n1-relative path without the `/superfish/api/n1` base.
 */
export function refreshStageN1Resource(path: string): boolean {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  let hit = false;
  for (const key of superfishTaggedCacheKeys()) {
    if (key.endsWith(suffix) || key.includes(`${suffix}?`)) {
      hit = refreshSuperfishTaggedCache(key) || hit;
    }
  }
  return hit;
}

export function createStageN1Clients(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
  const apiBase = (options.baseUrl ?? "/superfish/api").replace(/\/+$/, "");
  const base = apiBase + "/n1";
  const fetchImpl = options.fetchImpl ?? fetch;
  // Each client instance gets its own read-cache namespace so two isolated
  // instances (tests, previews, separate hosts) never share stale payloads.
  const scope = `n1:${++stageN1ClientSequence}:`;

  async function request<T>(
    method: Method,
    path: string,
    body?: object,
    options: { readonly root?: boolean; readonly timeoutMs?: number | null } = {},
  ): Promise<T> {
    // URL parsers normalize standalone dot segments even after encodeURIComponent.
    if (path.split("?", 1)[0].split("/").slice(1).some(part => !part || part === "." || part === "..")) {
      throw new Error("请求缺少有效的记录编号");
    }
    const root = options.root === true;
    const result = await requestSuperfishJson<T>(path, {
      baseUrl: root ? apiBase : base,
      fetchImpl,
      // Ordinary n1 calls keep their historical "no client-side timeout" behavior; only the
      // R-08 real re-probe routes (root) carry the 120s budget and its dedicated timeout copy.
      timeoutMs: options.timeoutMs !== undefined ? options.timeoutMs : root ? 120_000 : null,
      acceptJson: false,
      method,
      ...(method !== "GET" ? { headers: { "Content-Type": "application/json" } } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (result.ok) return result.data;
    switch (result.kind) {
      case "timeout":
        throw new Error(
          root ? "重新探测超时，已停止等待；请前往设备设置查看或稍后重试" : "请求超时，请稍后重试",
          { cause: result.cause },
        );
      case "aborted":
        throw new Error("请求已取消", { cause: result.cause });
      case "network":
        throw new Error("无法连接服务，请检查网络后重试", { cause: result.cause });
      case "invalid_json":
        throw new Error(`服务返回的内容无法解析（HTTP ${result.status}）`, { cause: result.cause });
      case "envelope": {
        if (result.missingData) throw new Error("服务响应缺少数据，请重试");
        const message = result.envelopeMessage;
        throw new Error(typeof message === "string" && message.trim()
          ? `请求失败：${message}`
          : `请求失败（HTTP ${result.status}），请稍后重试`);
      }
    }
    throw new Error("请求失败，请稍后重试");
  }

  /** R-08：访问 `/superfish/api` 根下现成的驻点/执行器探测路由（不是再读一次 SQL 缓存）。 */
  function rootRequest<T>(method: Method, path: string, body?: object): Promise<T> {
    return request<T>(method, path, body, { root: true });
  }

  // Outcome-only writes are addressed by outcome id; remember id → projectId
  // from any outcome-shaped response so their project-level tags resolve too.
  const outcomeProjectIds = new Map<string, string>();

  function rememberOutcomeProjects(value: unknown): void {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const child of value) rememberOutcomeProjects(child);
      return;
    }
    const rec = value as Record<string, unknown>;
    if (typeof rec.id === "string" && typeof rec.projectId === "string") {
      outcomeProjectIds.set(rec.id, rec.projectId);
    }
    for (const child of Object.values(rec)) {
      if (child && typeof child === "object") rememberOutcomeProjects(child);
    }
  }

  function writeContext(context: StageN1TagContext): StageN1TagContext {
    if (context.outcomeId && !context.projectId) {
      const projectId = outcomeProjectIds.get(context.outcomeId);
      if (projectId) return { ...context, projectId };
    }
    return context;
  }

  function afterWriteSuccess(methodName: string, context: StageN1TagContext, data: unknown): void {
    rememberOutcomeProjects(data);
    const tags = stageN1WriteInvalidationTags(methodName, writeContext(context));
    if (tags.length > 0) invalidateTags(tags);
  }

  // Tagged read-through: short TTL + in-flight single-flight; a write success
  // invalidates every tag variant (all query-string keys carry the same tags).
  function read<T>(methodName: string, path: string, context: StageN1TagContext = {}): Promise<T> {
    const tags = stageN1ReadTags(methodName, context);
    if (tags.length === 0) {
      return request<T>("GET", path).then(result => { rememberOutcomeProjects(result); return result; });
    }
    const key = `${scope}${base}${path}`;
    const extraTags = methodName === "listOutcomes"
      ? (data: T) => Array.isArray(data)
        ? (data as Array<{ id?: unknown }>)
          .filter(entry => entry !== null && typeof entry === "object" && typeof entry.id === "string")
          .map(entry => `outcome:${String(entry.id)}`)
        : []
      : undefined;
    return readSuperfishTaggedCache<T>(key, tags, () => request<T>("GET", path), { extraTags })
      .then(result => { rememberOutcomeProjects(result); return result; });
  }

  // Successful write → invalidate mapped read tags (and broadcast the event);
  // a failed write never invalidates and its promise is never cached.
  async function write<T>(methodName: string, method: Method, path: string, body?: object, context: StageN1TagContext = {}): Promise<T> {
    const data = await request<T>(method, path, body);
    afterWriteSuccess(methodName, context, data);
    return data;
  }

  // These commands return an acknowledgement on the wire, but no value to the page.
  async function command(methodName: string, method: "POST" | "DELETE", path: string, body?: object, context: StageN1TagContext = {}): Promise<void> {
    const data = await request<unknown>(method, path, body);
    afterWriteSuccess(methodName, context, data);
  }

  function refreshResource(path: string): boolean {
    const suffix = path.startsWith("/") ? path : `/${path}`;
    let hit = false;
    for (const key of superfishTaggedCacheKeys()) {
      if (key.startsWith(`${scope}${base}${suffix}`)) hit = refreshSuperfishTaggedCache(key) || hit;
    }
    return hit;
  }

  const projectClientBase: StageN1ProjectApiClient = {
    listProjects: () => read("listProjects", "/projects"),
    createProject: input => write("createProject", "POST", "/projects", input),
    getProject: (pid, opts) => {
      if (opts?.force) {
        // Drop the exact tag-cache entry AND its in-flight promise (bumping tagCacheEpoch so any
        // earlier in-flight read cannot write stale data back), then go through normal read-through
        // so this real GET also refreshes the tag cache for subsequent non-force readers.
        refreshSuperfishTaggedCache(`${scope}${base}${project(pid)}`);
      }
      return read("getProject", project(pid), { projectId: pid });
    },
    renameProject: (pid, name) => write("renameProject", "PATCH", project(pid), { name }, { projectId: pid }),
    archiveProject: (pid, archived) => command("archiveProject", "POST", `${project(pid)}/archive`, { archived }, { projectId: pid }),
    deleteProject: pid => command("deleteProject", "DELETE", project(pid), undefined, { projectId: pid }),
    saveProjectGoal: (pid, content) => write("saveProjectGoal", "PUT", `${project(pid)}/goal`, { content }, { projectId: pid }),
    listProjectResources: pid => read("listProjectResources", `${project(pid)}/resources`, { projectId: pid }),
    getExecutorCatalog: () => read("getExecutorCatalog", "/executor-catalog"),
    listBots: () => read("listBots", "/bots/options"),
    listProjectSessions: pid => read("listProjectSessions", `${project(pid)}/sessions`, { projectId: pid }),
    listCandidateSessions: pid => read("listCandidateSessions", `${project(pid)}/session-candidates`, { projectId: pid }),
    bindProjectSessions: (pid, input) => write("bindProjectSessions", "POST", `${project(pid)}/sessions`, input, { projectId: pid }),
    updateProjectSession: (pid, uid, patch) => write("updateProjectSession", "PATCH", session(pid, uid), patch, { projectId: pid }),
    unbindProjectSession: (pid, uid) => command("unbindProjectSession", "DELETE", session(pid, uid), undefined, { projectId: pid }),
    getProjectSettings: pid => read("getProjectSettings", `${project(pid)}/settings`, { projectId: pid }),
    saveProjectSettings: (pid, settings) => write("saveProjectSettings", "PUT", `${project(pid)}/settings`, settings, { projectId: pid }),
    listOutcomes: pid => read("listOutcomes", `${project(pid)}/outcomes`, { projectId: pid }),
    createOutcome: (pid, input) => write("createOutcome", "POST", `${project(pid)}/outcomes`, input, { projectId: pid }),
    updateOutcomeRequirement: (oid, input) => write("updateOutcomeRequirement", "PATCH", outcome(oid), input, { outcomeId: oid }),
    pushOutcomeAsk: (oid, input) => write("pushOutcomeAsk", "POST", `${outcome(oid)}/ask`, input, { outcomeId: oid }),
    acceptOutcomeVersion: (oid, versionId) => write("acceptOutcomeVersion", "POST", `${outcome(oid)}/accept`, { versionId }, { outcomeId: oid }),
    intakeOutcomeVersion: (oid, input) => write("intakeOutcomeVersion", "POST", `${outcome(oid)}/intake`, input, { outcomeId: oid }),
    organizeOutcomeGroups: (oid, input) => write("organizeOutcomeGroups", "POST", `${outcome(oid)}/organize`, input, { outcomeId: oid }),
  };

  const projectClient = {
    ...projectClientBase,
    /**
     * R-08：依次调用现成的真实探测路由：
     * - `POST /superfish/api/stations/:nodeId/probe`（远程驻点 SSH 真实探测并写回节点状态）
     * - `POST /superfish/api/executors/:executorId/probe`（本机 CLI 执行器真实探测并写回探测账本）
     * 每个探测失败只记入报告、不吞掉其他探测结果；最后清掉执行目录的读缓存，供调用方重读。
     */
    async refreshExecutorConnections(): Promise<N1ConnectionRefreshReport> {
      const devices: Array<{
        deviceId: string; label: string; ready: boolean; status: string; detail?: string;
      }> = [];
      const executors: Array<{
        executorId: string; kind: string; ready: boolean; status: string; detail?: string;
      }> = [];
      const errors: string[] = [];
      const catalog = await request<N1DeviceGroup[]>("GET", "/executor-catalog");
      const seenDevices = new Set<string>();
      for (const group of catalog) {
        if ((group.group !== "device" && group.deviceId === null) || !group.deviceId || seenDevices.has(group.deviceId)) continue;
        seenDevices.add(group.deviceId);
        try {
          const result = await rootRequest<{ status?: string; detail?: string }>(
            "POST", `/stations/${encodeURIComponent(group.deviceId)}/probe`, {},
          );
          const status = typeof result?.status === "string" ? result.status : "unknown";
          const detail = typeof result?.detail === "string" && result.detail.trim() ? result.detail : undefined;
          devices.push({ deviceId: group.deviceId, label: group.label, ready: status === "ready", status, ...(detail ? { detail } : {}) });
        } catch (error) {
          devices.push({ deviceId: group.deviceId, label: group.label, ready: false, status: "error", detail: errorText(error) });
        }
      }
      try {
        const list = await rootRequest<Array<Record<string, unknown>>>("GET", "/executors");
        const targets = list.filter((row) => row && row.enabled !== false && typeof row.executorId === "string"
          && ["cli_codex", "cli_claude", "cli_custom"].includes(String(row.kind)));
        for (const row of targets) {
          const executorId = String(row.executorId);
          const kind = String(row.kind);
          try {
            const result = await rootRequest<{ status?: string; detail?: string }>(
              "POST", `/executors/${encodeURIComponent(executorId)}/probe`, {},
            );
            const status = typeof result?.status === "string" ? result.status : "unknown";
            const detail = typeof result?.detail === "string" && result.detail.trim() ? result.detail : undefined;
            executors.push({ executorId, kind, ready: status === "ready", status, ...(detail ? { detail } : {}) });
          } catch (error) {
            executors.push({ executorId, kind, ready: false, status: "error", detail: errorText(error) });
          }
        }
      } catch (error) {
        errors.push(`读取本机代理列表失败：${errorText(error)}`);
      }
      refreshStageN1Resource("/executor-catalog");
      return { devices, executors, errors };
    },
  };

  function knowledgeQuery(path: string, input?: object) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    return `/knowledge/${path}${params.size ? `?${params}` : ''}`;
  }
  const knowledgeClient: KnowledgeApiClient = {
    getKnowledgeGraph: () => read("getKnowledgeGraph", "/knowledge/graph"),
    getKnowledgeTree: input => read("getKnowledgeTree", knowledgeQuery("tree", input)),
    listKnowledgeTags: () => read("listKnowledgeTags", "/knowledge/tags"),
    createKnowledgeDoc: input => write("createKnowledgeDoc", "POST", "/knowledge/docs", input),
    createKnowledgeMemory: input => write("createKnowledgeMemory", "POST", "/knowledge/memories", input),
    setDocumentAiVisible: (id, visible) => command("setDocumentAiVisible", "POST", `${item(id)}/visibility`, { visible }, { documentId: id }),
    listTrashDocs: () => read("listTrashDocs", "/knowledge/trash"),
    restoreTrashedDoc: id => write("restoreTrashedDoc", "POST", `/knowledge/trash/${encodeURIComponent(id)}/restore`, {}),
    purgeTrashedDoc: id => command("purgeTrashedDoc", "POST", `/knowledge/trash/${encodeURIComponent(id)}/purge`, { confirm: true }),
    checkKnowledgeBrokenLinks: () => read("checkKnowledgeBrokenLinks", "/knowledge/broken-links"),
    listKnowledgeBatches: () => read("listKnowledgeBatches", "/knowledge/batches"),
    rollbackKnowledgeBatch: id => write("rollbackKnowledgeBatch", "POST", `/knowledge/batches/${encodeURIComponent(id)}/rollback`, {}),
    rebuildGraphLinks: () => write("rebuildGraphLinks", "POST", "/knowledge/rebuild-links", {}),
    backfillKnowledgeTags: () => write("backfillKnowledgeTags", "POST", "/knowledge/backfill-tags", {}),
    getCorpusFacets: input => read("getCorpusFacets", knowledgeQuery("corpus/facets", input)),
    listCorpusSessions: input => read("listCorpusSessions", knowledgeQuery("corpus/sessions", input)),
    searchCorpus: input => read("searchCorpus", knowledgeQuery("corpus/search", input)),
    getCorpusTranscript: input => read("getCorpusTranscript", knowledgeQuery("corpus/transcript", input)),
    getCorpusSegment: input => read("getCorpusSegment", knowledgeQuery("corpus/segment", input)),
    excerptCorpusToMemory: input => write("excerptCorpusToMemory", "POST", "/knowledge/corpus/excerpt", input),
    proposeCorpusResource: input => write("proposeCorpusResource", "POST", "/knowledge/corpus/resource", input),
    listReaderItems(input) {
      const filters = new URLSearchParams();
      for (const key of ["side", "query", "directory", "category", "scopeKind", "status", "tag"] as const) {
        const value = input?.[key];
        if (value !== undefined) filters.set(key, value);
      }
      return read("listReaderItems", `/knowledge/items${filters.size ? `?${filters}` : ""}`);
    },
    getReaderItem: id => read("getReaderItem", item(id), { documentId: id }),
    getItemProvenance: id => read("getItemProvenance", `${item(id)}/provenance`, { documentId: id }),
    excerptToMemory: input => write("excerptToMemory", "POST", "/knowledge/excerpt", input),
    reviewMemoryItem: input => command("reviewMemoryItem", "POST", "/knowledge/review", input),
    updateReaderDocument: async (id, bodyMarkdown, expectedBase) => {
      if (!expectedBase || (expectedBase.version === undefined && !expectedBase.sha256)) {
        throw new Error("缺少原始版本，请刷新后重新编辑");
      }
      return write("updateReaderDocument", "PUT", item(id), { bodyMarkdown, expectedBase }, { documentId: id });
    },
    trashReaderItem: id => command("trashReaderItem", "POST", `${item(id)}/trash`, undefined, { documentId: id }),
  };

  const botClient: BotPageApiClient = {
    listBotSummaries: () => read("listBotSummaries", "/bots"),
    getBotDetail: id => read("getBotDetail", bot(id), { botId: id }),
    updateBotProfile: (id, input) => write("updateBotProfile", "PATCH", bot(id), input, { botId: id }),
    forgetBotMemory: (id, mid) => command("forgetBotMemory", "POST", `${bot(id)}/memories/${encodeURIComponent(mid)}/forget`, undefined, { botId: id }),
  };
  return { projectClient, knowledgeClient, botClient, refreshResource, onCacheInvalidated };
}
