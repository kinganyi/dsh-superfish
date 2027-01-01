/**
 * 外部绑定目标（包内 Codex 等）的只读旁观数据源：
 * 直接 POST `${apiBase}/agent-links/observe`，body 为 `{sessionUid, expectedGeneration}`，
 * 解析 `{ok:true,data:{turns,generation?,note?}}` 信封。默认 apiBase 为同源相对路径
 * `/superfish/api`，绝不拼接外部域；非 2xx 或 ok=false 一律抛出带 code 的错误。
 *
 * 只做只读观察：不发消息、不 retain 宿主会话、不写任何内容。
 */
import type { SpectateLinkSource, SpectateLinkTurn } from './types.ts';
import type { SpectateManager } from './manager.ts';

/** 观察接口路径（相对 apiBase）。 */
export const AGENT_LINK_OBSERVE_PATH = '/agent-links/observe';
/** 默认 apiBase（同源相对路径，绝不指外部域）。 */
export const AGENT_LINK_DEFAULT_API_BASE = '/superfish/api';
/** 默认轮询间隔（毫秒）。 */
export const AGENT_LINK_DEFAULT_POLL_INTERVAL_MS = 4_000;
/** 便于面板直接使用的默认标题。 */
export const AGENT_LINK_DEFAULT_TITLE = '外部绑定目标';

/** 外部目标观察失败：带稳定 code（如 STALE_GENERATION / LINK_OBSERVE_HTTP_404）。 */
export class AgentLinkSourceError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'AgentLinkSourceError';
    this.code = code;
    this.status = status;
  }
}

export interface AgentLinkObserveSourceInput {
  readonly sessionUid: string;
  readonly generation?: number | null;
  readonly apiBase?: string;
  readonly fetchImpl?: typeof fetch;
  /** 覆盖默认轮询间隔；<=0 关闭自动轮询（测试或手动刷新时用）。 */
  readonly pollIntervalMs?: number;
}

export interface OpenAgentLinkSpectateWindowInput extends AgentLinkObserveSourceInput {
  readonly title?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  if (typeof error === 'string' && error.length > 0) return error;
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0) return name;
  }
  return '未知错误';
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function abortError(): Error {
  const error = new Error('外部目标观察请求已取消');
  error.name = 'AbortError';
  return error;
}

function normalizeApiBase(value: string | undefined): string {
  const raw = typeof value === 'string' && value.trim().length > 0 ? value.trim() : AGENT_LINK_DEFAULT_API_BASE;
  return raw.replace(/\/+$/u, '');
}

function readOk(response: unknown): boolean {
  if (!response || typeof response !== 'object') return false;
  const record = response as { ok?: unknown; status?: unknown };
  if (typeof record.ok === 'boolean') return record.ok;
  return typeof record.status === 'number' && record.status >= 200 && record.status < 300;
}

function readStatus(response: unknown): number | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const status = (response as { status?: unknown }).status;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

async function readResponseBody(response: unknown): Promise<string> {
  if (!response || typeof response !== 'object') return '';
  const text = (response as { text?: unknown }).text;
  if (typeof text === 'function') {
    const value = await (text as () => Promise<unknown>).call(response);
    return typeof value === 'string' ? value : '';
  }
  const json = (response as { json?: unknown }).json;
  if (typeof json === 'function') {
    try {
      const value = await (json as () => Promise<unknown>).call(response);
      return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
    } catch {
      return '';
    }
  }
  return '';
}

/** 尽力从信封里取 `error.code` / `error.message`（非 JSON 或非信封返回 undefined）。 */
function readEnvelopeError(envelope: Record<string, unknown> | undefined): {
  code?: string;
  message?: string;
} {
  if (!envelope) return {};
  const error = isRecord(envelope.error) ? envelope.error : undefined;
  const code =
    error && typeof error.code === 'string' && error.code.length > 0
      ? error.code
      : typeof envelope.code === 'string' && envelope.code.length > 0
        ? envelope.code
        : undefined;
  const message =
    error && typeof error.message === 'string' && error.message.length > 0
      ? error.message
      : typeof envelope.message === 'string' && envelope.message.length > 0
        ? envelope.message
        : undefined;
  return {
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

function normalizeTurns(raw: readonly unknown[]): SpectateLinkTurn[] {
  const turns: SpectateLinkTurn[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const role = item.role;
    const text = item.text;
    if ((role !== 'user' && role !== 'assistant') || typeof text !== 'string') continue;
    const eventId =
      typeof item.eventId === 'string' && item.eventId.length > 0 ? item.eventId : undefined;
    turns.push({ role, text, ...(eventId === undefined ? {} : { eventId }) });
  }
  return turns;
}

/**
 * 创建外部绑定目标的只读旁观源：load(expectedGeneration, signal) 直接 POST observe 接口。
 * 非 2xx / ok=false 抛出 AgentLinkSourceError（带 code，便于上层识别 STALE/GENERATION）。
 */
export function createAgentLinkObserveSource(input: AgentLinkObserveSourceInput): SpectateLinkSource {
  const sessionUid = typeof input.sessionUid === 'string' ? input.sessionUid.trim() : '';
  const apiBase = normalizeApiBase(input.apiBase);
  const url = `${apiBase}${AGENT_LINK_OBSERVE_PATH}`;
  const initialGeneration = input.generation ?? null;
  const pollIntervalMs =
    typeof input.pollIntervalMs === 'number' && Number.isFinite(input.pollIntervalMs)
      ? input.pollIntervalMs
      : AGENT_LINK_DEFAULT_POLL_INTERVAL_MS;
  return {
    pollIntervalMs,
    async load(expectedGeneration, signal) {
      if (sessionUid.length === 0) {
        throw new AgentLinkSourceError('LINK_OBSERVE_INVALID_INPUT', '缺少外部目标会话标识');
      }
      if (signal?.aborted) throw abortError();
      const fetcher =
        input.fetchImpl ??
        (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : undefined);
      if (typeof fetcher !== 'function') {
        throw new AgentLinkSourceError('LINK_OBSERVE_UNAVAILABLE', '当前环境无法读取外部目标对话');
      }
      const expected = expectedGeneration === null || expectedGeneration === undefined
        ? initialGeneration
        : expectedGeneration;
      let response: unknown;
      try {
        response = await fetcher(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          cache: 'no-store',
          credentials: 'same-origin',
          body: JSON.stringify({ sessionUid, expectedGeneration: expected }),
          ...(signal === undefined ? {} : { signal }),
        });
      } catch (error) {
        if (signal?.aborted || isAbortLike(error)) throw error;
        throw new AgentLinkSourceError(
          'LINK_OBSERVE_NETWORK',
          `无法连接外部目标观察接口：${describeError(error)}`,
        );
      }
      let raw = '';
      try {
        raw = await readResponseBody(response);
      } catch (error) {
        if (signal?.aborted || isAbortLike(error)) throw error;
        raw = '';
      }
      let parsed: unknown;
      try {
        parsed = raw.length > 0 ? JSON.parse(raw) : undefined;
      } catch {
        parsed = undefined;
      }
      const envelope = isRecord(parsed) ? parsed : undefined;
      const status = readStatus(response);
      const ok = readOk(response);
      if (!ok) {
        const envelopeError = readEnvelopeError(envelope);
        throw new AgentLinkSourceError(
          envelopeError.code ?? `LINK_OBSERVE_HTTP_${status ?? 'ERROR'}`,
          envelopeError.message ?? `读取外部目标失败（HTTP ${status ?? '未知'}）`,
          status,
        );
      }
      if (envelope === undefined || envelope.ok !== true) {
        if (envelope && envelope.ok === false) {
          const envelopeError = readEnvelopeError(envelope);
          throw new AgentLinkSourceError(
            envelopeError.code ?? 'LINK_OBSERVE_FAILED',
            envelopeError.message ?? '读取外部目标失败',
            status,
          );
        }
        throw new AgentLinkSourceError(
          'LINK_OBSERVE_INVALID_RESPONSE',
          '外部目标返回了无法识别的数据',
          status,
        );
      }
      const data = isRecord(envelope.data) ? envelope.data : undefined;
      const rawTurns = data && Array.isArray(data.turns) ? data.turns : undefined;
      if (rawTurns === undefined) {
        throw new AgentLinkSourceError(
          'LINK_OBSERVE_INVALID_RESPONSE',
          '外部目标返回了无法识别的对话',
          status,
        );
      }
      const turns = normalizeTurns(rawTurns);
      const generationField = data && 'generation' in data ? data.generation : undefined;
      const hasGeneration =
        (typeof generationField === 'number' && Number.isFinite(generationField)) || generationField === null;
      return {
        turns,
        ...(hasGeneration ? { generation: generationField as number | null } : {}),
        ...(typeof data?.note === 'string' && data.note.length > 0 ? { note: data.note } : {}),
      };
    },
  };
}

/**
 * 便捷函数：为外部绑定目标创建只读 observe 源，并在管理器里打开（或置顶/换源刷新）旁观窗口。
 * 返回窗口 key（`agent-link:<sessionUid>`）；被管理器拒绝时返回空串。
 */
export function openAgentLinkSpectateWindow(
  manager: Pick<SpectateManager, 'openAgentLink'>,
  input: OpenAgentLinkSpectateWindowInput,
): string {
  const source = createAgentLinkObserveSource({
    sessionUid: input.sessionUid,
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    ...(input.apiBase === undefined ? {} : { apiBase: input.apiBase }),
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    ...(input.pollIntervalMs === undefined ? {} : { pollIntervalMs: input.pollIntervalMs }),
  });
  const title = typeof input.title === 'string' && input.title.trim().length > 0
    ? input.title.trim()
    : AGENT_LINK_DEFAULT_TITLE;
  return manager.openAgentLink({
    sessionUid: input.sessionUid,
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    title,
    source,
  });
}
