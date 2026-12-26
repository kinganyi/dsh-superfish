import type {
  BotEnhancementsClient,
  N1BotFunctionDraft,
  N1BotFunctionExport,
  N1BotFunctionOption,
  N1BotFunctionPublishResult,
  N1BotFunctionsView,
  N1BotMemoryBuckets,
} from "../../../shared/n1-bot-overview-contract.ts";

export type { BotEnhancementsClient } from "../../../shared/n1-bot-overview-contract.ts";

type Method = "GET" | "POST";
type Envelope<T> = { ok: boolean; data: T | null; error: { code: string; message: string } | null };

/** 伙伴页深化独立 fetch client：与 stage-n1/api-client 同源同信封（/superfish/api/n1/*）。 */
export function createBotEnhancementsClient(options: { baseUrl?: string; fetchImpl?: typeof fetch } = {}): BotEnhancementsClient {
  const base = (options.baseUrl ?? "/superfish/api").replace(/\/+$/, "") + "/n1";
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request<T>(method: Method, path: string, body?: object): Promise<T> {
    if (path.split("?", 1)[0].split("/").slice(1).some((part) => !part || part === "." || part === "..")) {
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
      result = (await response.json()) as Envelope<T>;
    } catch (cause) {
      throw new Error(`服务返回的内容无法解析（HTTP ${response.status}）`, { cause });
    }
    if (!response.ok || result?.ok !== true) {
      const message = result?.error?.message;
      throw new Error(typeof message === "string" && message.trim() ? message : `请求失败（HTTP ${response.status}），请稍后重试`);
    }
    if (!("data" in result) || result.data === undefined) throw new Error("服务响应缺少数据，请重试");
    return result.data as T;
  }

  const id = (value: string) => encodeURIComponent(value);
  return {
    getBotMemoryBuckets: (botId: string): Promise<N1BotMemoryBuckets> =>
      request("GET", `/bots/${id(botId)}/memory-buckets`),
    listBotFunctions: (botId: string): Promise<N1BotFunctionsView> =>
      request("GET", `/bot-functions/bot/${id(botId)}`),
    listAvailableFunctions: (): Promise<readonly N1BotFunctionOption[]> => request("GET", "/bot-functions"),
    mountBotFunction: (botId: string, functionId: string) =>
      request<{ botId: string; functionId: string }>("POST", `/bot-functions/bot/${id(botId)}/mount`, { functionId }),
    unmountBotFunction: (botId: string, functionId: string) =>
      request<{ botId: string; functionId: string }>("POST", `/bot-functions/bot/${id(botId)}/unmount`, { functionId }),
    exportFunctionMarkdown: (functionId: string): Promise<N1BotFunctionExport> =>
      request("GET", `/bot-functions/${id(functionId)}/export`),
    importFunctionDraft: (text: string): Promise<N1BotFunctionDraft> =>
      request("POST", "/bot-functions/import", { text }),
    publishFunctionRevision: (input): Promise<N1BotFunctionPublishResult> =>
      request("POST", `/bot-functions/${id(input.functionId)}/publish`, { revision: input.revision, confirmed: input.confirmed }),
  };
}
