import type {
  BotPageApiClient,
  KnowledgeApiClient,
  StageN1ProjectApiClient,
} from "../../shared/stage-n1-contracts.ts";

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

type Envelope<T> = {
  ok: boolean;
  data: T;
  error: { code: string; message: string } | null;
};

const project = (id: string) => `/projects/${encodeURIComponent(id)}`;
const session = (pid: string, uid: string) => `${project(pid)}/sessions/${encodeURIComponent(uid)}`;
const outcome = (id: string) => `/outcomes/${encodeURIComponent(id)}`;
const item = (id: string) => `/knowledge/items/${encodeURIComponent(id)}`;
const bot = (id: string) => `/bots/${encodeURIComponent(id)}`;

export function createStageN1Clients(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}) {
  const base = (options.baseUrl ?? "/superfish/api").replace(/\/+$/, "") + "/n1";
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(method: Method, path: string, body?: object): Promise<T> {
    // URL parsers normalize standalone dot segments even after encodeURIComponent.
    if (path.split("?", 1)[0].split("/").slice(1).some(part => !part || part === "." || part === "..")) {
      throw new Error("请求缺少有效的记录编号");
    }
    const init: RequestInit = { method };
    if (method !== "GET") init.headers = { "Content-Type": "application/json" };
    if (body !== undefined) init.body = JSON.stringify(body);
    let response: Response;
    try {
      response = await fetchImpl(base + path, init);
    } catch (cause) {
      throw new Error("无法连接服务，请检查网络后重试", { cause });
    }
    let result: Envelope<T> | null;
    try {
      result = await response.json();
    } catch (cause) {
      throw new Error(`服务返回的内容无法解析（HTTP ${response.status}）`, { cause });
    }
    if (!response.ok || result?.ok !== true) {
      const message = result?.error?.message;
      throw new Error(typeof message === "string" && message.trim()
        ? `请求失败：${message}`
        : `请求失败（HTTP ${response.status}），请稍后重试`);
    }
    if (!("data" in result)) throw new Error("服务响应缺少数据，请重试");
    return result.data;
  }

  // These commands return an acknowledgement on the wire, but no value to the page.
  async function command(method: "POST" | "DELETE", path: string, body?: object): Promise<void> {
    await request(method, path, body);
  }

  const projectClient: StageN1ProjectApiClient = {
    listProjects: () => request("GET", "/projects"),
    createProject: input => request("POST", "/projects", input),
    getProject: pid => request("GET", project(pid)),
    renameProject: (pid, name) => request("PATCH", project(pid), { name }),
    archiveProject: (pid, archived) => command("POST", `${project(pid)}/archive`, { archived }),
    deleteProject: pid => command("DELETE", project(pid)),
    saveProjectGoal: (pid, content) => request("PUT", `${project(pid)}/goal`, { content }),
    listProjectResources: pid => request("GET", `${project(pid)}/resources`),
    getExecutorCatalog: () => request("GET", "/executor-catalog"),
    listBots: () => request("GET", "/bots/options"),
    listProjectSessions: pid => request("GET", `${project(pid)}/sessions`),
    listCandidateSessions: pid => request("GET", `${project(pid)}/session-candidates`),
    bindProjectSessions: (pid, input) => request("POST", `${project(pid)}/sessions`, input),
    updateProjectSession: (pid, uid, patch) => request("PATCH", session(pid, uid), patch),
    unbindProjectSession: (pid, uid) => command("DELETE", session(pid, uid)),
    getProjectSettings: pid => request("GET", `${project(pid)}/settings`),
    saveProjectSettings: (pid, settings) => request("PUT", `${project(pid)}/settings`, settings),
    listOutcomes: pid => request("GET", `${project(pid)}/outcomes`),
    createOutcome: (pid, input) => request("POST", `${project(pid)}/outcomes`, input),
    updateOutcomeRequirement: (oid, input) => request("PATCH", outcome(oid), input),
    pushOutcomeAsk: (oid, input) => request("POST", `${outcome(oid)}/ask`, input),
    acceptOutcomeVersion: (oid, versionId) => request("POST", `${outcome(oid)}/accept`, { versionId }),
    intakeOutcomeVersion: (oid, input) => request("POST", `${outcome(oid)}/intake`, input),
    organizeOutcomeGroups: (oid, input) => request("POST", `${outcome(oid)}/organize`, input),
  };

  function knowledgeQuery(path: string, input?: object) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input ?? {})) {
      if (value !== undefined && value !== null) params.set(key, String(value));
    }
    return `/knowledge/${path}${params.size ? `?${params}` : ''}`;
  }
  const knowledgeClient: KnowledgeApiClient = {
    getKnowledgeGraph: () => request("GET", "/knowledge/graph"),
    getKnowledgeTree: input => request("GET", knowledgeQuery("tree", input)),
    listKnowledgeTags: () => request("GET", "/knowledge/tags"),
    createKnowledgeDoc: input => request("POST", "/knowledge/docs", input),
    createKnowledgeMemory: input => request("POST", "/knowledge/memories", input),
    setDocumentAiVisible: (id, visible) => command("POST", `${item(id)}/visibility`, { visible }),
    listTrashDocs: () => request("GET", "/knowledge/trash"),
    restoreTrashedDoc: id => request("POST", `/knowledge/trash/${encodeURIComponent(id)}/restore`, {}),
    purgeTrashedDoc: id => command("POST", `/knowledge/trash/${encodeURIComponent(id)}/purge`, { confirm: true }),
    checkKnowledgeBrokenLinks: () => request("GET", "/knowledge/broken-links"),
    listKnowledgeBatches: () => request("GET", "/knowledge/batches"),
    rollbackKnowledgeBatch: id => request("POST", `/knowledge/batches/${encodeURIComponent(id)}/rollback`, {}),
    rebuildGraphLinks: () => request("POST", "/knowledge/rebuild-links", {}),
    backfillKnowledgeTags: () => request("POST", "/knowledge/backfill-tags", {}),
    getCorpusFacets: input => request("GET", knowledgeQuery("corpus/facets", input)),
    listCorpusSessions: input => request("GET", knowledgeQuery("corpus/sessions", input)),
    searchCorpus: input => request("GET", knowledgeQuery("corpus/search", input)),
    getCorpusTranscript: input => request("GET", knowledgeQuery("corpus/transcript", input)),
    getCorpusSegment: input => request("GET", knowledgeQuery("corpus/segment", input)),
    excerptCorpusToMemory: input => request("POST", "/knowledge/corpus/excerpt", input),
    proposeCorpusResource: input => request("POST", "/knowledge/corpus/resource", input),
    listReaderItems(input) {
      const filters = new URLSearchParams();
      for (const key of ["side", "query", "directory", "category", "scopeKind", "status", "tag"] as const) {
        const value = input?.[key];
        if (value !== undefined) filters.set(key, value);
      }
      return request("GET", `/knowledge/items${filters.size ? `?${filters}` : ""}`);
    },
    getReaderItem: id => request("GET", item(id)),
    getItemProvenance: id => request("GET", `${item(id)}/provenance`),
    excerptToMemory: input => request("POST", "/knowledge/excerpt", input),
    reviewMemoryItem: input => command("POST", "/knowledge/review", input),
    updateReaderDocument: async (id, bodyMarkdown, expectedBase) => {
      if (!expectedBase || (expectedBase.version === undefined && !expectedBase.sha256)) {
        throw new Error("缺少原始版本，请刷新后重新编辑");
      }
      return request("PUT", item(id), { bodyMarkdown, expectedBase });
    },
    trashReaderItem: id => command("POST", `${item(id)}/trash`),
  };

  const botClient: BotPageApiClient = {
    listBotSummaries: () => request("GET", "/bots"),
    getBotDetail: id => request("GET", bot(id)),
    updateBotProfile: (id, input) => request("PATCH", bot(id), input),
    forgetBotMemory: (id, mid) => command("POST", `${bot(id)}/memories/${encodeURIComponent(mid)}/forget`),
  };
  return { projectClient, knowledgeClient, botClient };
}
