/**
 * N1 双图谱数据加载：`/superfish/api/n1/knowledge/graph` 的带参请求与响应信封解析。
 * 不走 api-client.ts（其 getKnowledgeGraph 无参数），这里直接用 fetch + credentials。
 *
 * 响应信封（route-helpers 的 ApiEnvelope）：{ ok: boolean, data: T|null, error: {code,message}|null, meta }
 */
import type { KnowledgeApiClient } from '../../../shared/stage-n1-contracts.ts';
import type { GraphQueryParams, N1KnowledgeGraphPayloadV3 } from '../../../shared/knowledge-graph-v3-contract.ts';

export interface GraphEnvelope<T> {
  ok: boolean;
  data: T | null;
  error?: { code?: string; message?: string } | null;
}

export function graphRequestUrl(params: GraphQueryParams = {}): string {
  const query = new URLSearchParams();
  if (params.kDepth !== undefined) query.set('kDepth', String(params.kDepth));
  if (params.mDepth !== undefined) query.set('mDepth', String(params.mDepth));
  if (params.kFocus) query.set('kFocus', params.kFocus);
  if (params.mFocus) query.set('mFocus', params.mFocus);
  if (params.maxPerSide !== undefined) query.set('maxPerSide', String(params.maxPerSide));
  const suffix = query.size ? `?${query.toString()}` : '';
  return `/superfish/api/n1/knowledge/graph${suffix}`;
}

export function parseGraphEnvelope(raw: unknown): N1KnowledgeGraphPayloadV3 {
  const envelope = raw as GraphEnvelope<N1KnowledgeGraphPayloadV3> | null;
  if (!envelope || envelope.ok !== true || !envelope.data) {
    const message = envelope?.error?.message || '图谱接口返回了无法识别的响应';
    throw new Error(message);
  }
  return envelope.data;
}

export async function fetchKnowledgeGraphV3(
  params: GraphQueryParams = {},
  fetchImpl: typeof fetch = fetch,
): Promise<N1KnowledgeGraphPayloadV3> {
  const response = await fetchImpl(graphRequestUrl(params), { credentials: 'include' });
  if (!response.ok) throw new Error(`图谱请求失败（${response.status}）`);
  return parseGraphEnvelope(await response.json());
}

/**
 * 优先走带参数的 v3 图谱请求；测试/旧预览环境 fetch 不可用时回退注入的 KnowledgeApiClient。
 * 回退只做兼容，不改变调用方拿到的 payload 形状。
 */
export async function loadKnowledgeGraph(
  params: GraphQueryParams = {},
  client?: Pick<KnowledgeApiClient, 'getKnowledgeGraph'>,
): Promise<N1KnowledgeGraphPayloadV3> {
  try {
    return await fetchKnowledgeGraphV3(params);
  } catch (error) {
    if (client) return (await client.getKnowledgeGraph()) as N1KnowledgeGraphPayloadV3;
    throw error;
  }
}
