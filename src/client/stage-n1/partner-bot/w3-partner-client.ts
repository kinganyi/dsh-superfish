/**
 * W3 伙伴 BOT 页深化独立 fetch client —— 只走 `w3-partner-routes.ts` 的 /superfish/api/w3/partner/*。
 * 与 bot-enhancements-client 同源同信封（{ ok, data, error }）。
 */

export interface W3PartnerMemoryItem {
  readonly entryId: string;
  readonly title: string;
  readonly excerpt: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly aiVisible: boolean;
  readonly sourceCount: number;
}

/** 长期记忆当前生效版本：附带完整正文，供编辑器冲突恢复对照与重试使用。 */
export interface W3PartnerLongTermCurrent extends W3PartnerMemoryItem {
  readonly body: string;
}

export interface W3PartnerProjectBucket {
  readonly projectId: string;
  readonly projectName: string;
  readonly shared: readonly W3PartnerMemoryItem[];
  readonly personal: readonly W3PartnerMemoryItem[];
  readonly sharedCount: number;
  readonly personalCount: number;
}

export interface W3PartnerMemoryBuckets {
  readonly botId: string;
  readonly longTerm: readonly W3PartnerMemoryItem[];
  readonly longTermCount: number;
  readonly projects: readonly W3PartnerProjectBucket[];
  readonly totalCount: number;
  readonly countNote: string;
  readonly generatedAt: string;
}

export interface W3PartnerMemoryCount {
  readonly botId: string;
  readonly totalCount: number;
  readonly longTermCount: number;
  readonly projectSharedCount: number;
  readonly projectPersonalCount: number;
}

export interface W3InjectionReceiptEntry {
  readonly entryId: string;
  readonly title: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly excerpt: string;
}

export interface W3InjectionReceiptBatch {
  readonly traceId: string;
  readonly ts: string;
  readonly sessionUid: string | null;
  readonly projectId: string | null;
  readonly entries: readonly W3InjectionReceiptEntry[];
}

export interface W3InjectionReceiptSession {
  readonly sessionUid: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly status: string;
}

export interface W3InjectionConfiguredSource {
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly count: number | null;
  readonly items: readonly string[];
}

export interface W3InjectionReceipt {
  readonly botId: string;
  readonly generatedAt: string;
  readonly ledger: {
    readonly basis: string;
    readonly label: string;
    readonly note: string;
    readonly totalRows: number;
    readonly totalBatches: number;
    readonly batches: readonly W3InjectionReceiptBatch[];
    readonly truncated: boolean;
    readonly nextCursor: string | null;
  };
  readonly configured: {
    readonly basis: string;
    readonly label: string;
    readonly note: string;
    readonly sources: readonly W3InjectionConfiguredSource[];
    readonly notes: readonly string[];
  };
  readonly sessions: readonly W3InjectionReceiptSession[];
}

export interface W3MemoryProvenanceNode {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
}

export interface W3MemoryProvenanceEdge {
  readonly rel: string;
  readonly direction: string;
  readonly node: W3MemoryProvenanceNode;
}

export interface W3MemoryProvenance {
  readonly entryId: string;
  readonly root: W3MemoryProvenanceNode;
  readonly hop1: readonly W3MemoryProvenanceEdge[];
  readonly hop2: readonly W3MemoryProvenanceEdge[];
}

export interface W3PartnerCreateResult {
  readonly botId: string;
  readonly name: string;
  readonly tagline: string;
  readonly avatarUrl: string | null;
}

export interface LongTermText {title:string;body:string;updatedAt?:string}
export interface W3PartnerClient {
  readLongTerm?(botId:string,memoryId:string):Promise<LongTermText>;
  resolveCurrentLongTerm?(botId:string,memoryId:string):Promise<W3PartnerLongTermCurrent>;
  saveLongTerm?(botId:string,input:LongTermText,memoryId?:string):Promise<W3PartnerMemoryItem>;
  getMemoryBuckets(botId: string): Promise<W3PartnerMemoryBuckets>;
  getMemoryCounts(): Promise<readonly W3PartnerMemoryCount[]>;
  addPersonalMemory(
    botId: string,
    projectId: string,
    input: { readonly title: string; readonly body: string; readonly tags?: readonly string[] },
  ): Promise<W3PartnerMemoryItem>;
  removePersonalMemory(botId: string, projectId: string, memoryId: string): Promise<{ removed: boolean; memoryId: string; note?: string }>;
  setMemoryAiVisible(botId: string, memoryId: string, aiVisible: boolean): Promise<{ entryId: string; aiVisible: boolean }>;
  getInjectionReceipt(
    botId: string,
    input?: { readonly sessionUid?: string; readonly cursor?: string; readonly limit?: number },
  ): Promise<W3InjectionReceipt>;
  getMemoryProvenance(memoryId: string): Promise<W3MemoryProvenance>;
  createPartner(input: { readonly name: string; readonly responsibility: string }): Promise<W3PartnerCreateResult>;
}

type Envelope<T> = { ok: boolean; data: T | null; error: { code: string; message: string } | null };

export function createW3PartnerClient(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): W3PartnerClient {
  const base = (options.baseUrl ?? "/superfish/api").replace(/\/+$/, "") + "/w3/partner";
  const fetchImpl = options.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
  const id = (value: string) => encodeURIComponent(value);

  async function request<T>(method: "GET" | "POST", path: string, body?: object): Promise<T> {
    if (path.split("?", 1)[0]?.split("/").slice(1).some((part) => !part || part === "." || part === "..")) {
      throw new Error("请求缺少有效的记录编号");
    }
    if (!fetchImpl) throw new Error("当前环境无法连接服务");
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
      result = (await response.json()) as Envelope<T>;
    } catch (cause) {
      throw new Error(`服务返回的内容无法解析（HTTP ${response.status}）`, { cause });
    }
    if (!response.ok || result?.ok !== true) {
      const message = result?.error?.message;
      const error = new Error(typeof message === "string" && message.trim() ? message : `请求失败（HTTP ${response.status}），请稍后重试`) as Error & { code?: string; status?: number };
      // 透传后端业务错误码与 HTTP 状态，调用方（如长期记忆编辑器的 STALE_MEMORY 冲突恢复）据此分支，不靠猜文案。
      error.code = typeof result?.error?.code === "string" ? result.error.code : undefined;
      error.status = response.status;
      throw error;
    }
    if (!("data" in result) || result.data === undefined || result.data === null) throw new Error("服务响应缺少数据，请重试");
    return result.data as T;
  }

  return {
    readLongTerm:(botId,memoryId)=>request("GET","/bots/"+id(botId)+"/long-term/"+id(memoryId)),
    resolveCurrentLongTerm:(botId,memoryId)=>request("GET","/bots/"+id(botId)+"/long-term/"+id(memoryId)+"/current"),
    saveLongTerm:(botId,input,memoryId)=>request("POST","/bots/"+id(botId)+"/long-term"+(memoryId?"/"+id(memoryId):""),input),
    getMemoryBuckets: (botId) => request("GET", `/bots/${id(botId)}/memory-buckets`),
    getMemoryCounts: () => request("GET", "/memory-counts"),
    addPersonalMemory: (botId, projectId, input) =>
      request("POST", `/bots/${id(botId)}/projects/${id(projectId)}/personal-memory`, input),
    removePersonalMemory: (botId, projectId, memoryId) =>
      request("POST", `/bots/${id(botId)}/projects/${id(projectId)}/personal-memory/${id(memoryId)}/remove`, {}),
    setMemoryAiVisible: (botId, memoryId, aiVisible) =>
      request("POST", `/bots/${id(botId)}/memories/${id(memoryId)}/ai-visible`, { aiVisible }),
    getInjectionReceipt: (botId, input = {}) => {
      const query = new URLSearchParams();
      if (input.sessionUid) query.set("session" + "Uid", input.sessionUid);
      if (input.cursor) query.set("cursor", input.cursor);
      if (input.limit !== undefined) query.set("limit", String(input.limit));
      const qs = query.toString();
      const suffix = qs.length > 0 ? `?${qs}` : "";
      return request("GET", `/bots/${id(botId)}/injection-receipt${suffix}`);
    },
    getMemoryProvenance: (memoryId) => request("GET", `/memories/${id(memoryId)}/provenance`),
    createPartner: (input) => request("POST", "/bots/quick-create", input),
  };
}
