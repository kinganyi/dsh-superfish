/**
 * 「超级肥鱼 · 日常总控」直连旗舰宿主会话的真实 HTTP 桥（前端侧唯一出口）。
 *
 * 四个真实端点（宿主 `src/host/routes/self-daily-session-routes.ts`，浏览器前缀 `/superfish/api`）：
 *  - GET  /home/daily-session                     -> { session: null | { hostSessionId, title, botId } }
 *  - GET  /home/daily-session/messages?sessionId= -> { sessionId, messages, lastSeq }（可带 after / limit；role 可为 error 终止错误）
 *  - POST /home/daily-session/send                -> { admitted: true, sessionId, requestId, runStage, runConfirmed, message }
 *  - POST /home/daily-session/open                -> 复用日常专属会话或显式创建（回执 requestId 须非空且与请求一致）
 *
 * 本模块只做传输与回执校验：不自动建会话、不挑「最近会话」、不代答、不把非 admitted 的回执当成功。
 * 传输统一走 `src/client/api.ts` 的 `fetchSuperfish` 与 `jsonRequestInit`。
 */
import {
  fetchSuperfish,
  jsonRequestInit,
  type FetchResult,
  type FetchSuperfishInit,
} from "../api.ts";

export interface DailySessionTarget {
  /** 宿主会话 id（`session-...`），后续 messages / send / openSession 的唯一目标。 */
  readonly hostSessionId: string;
  readonly title: string;
  readonly botId: string;
}

export type DailyMessageRole = "user" | "assistant" | "error";

export interface DailySessionMessage {
  readonly id: string;
  readonly seq: number;
  readonly role: DailyMessageRole;
  readonly text: string;
  readonly createdAt: string;
  /** 该助手最终回复之前累计的工具调用次数（宿主映射真实事件得出）。 */
  readonly toolCount?: number;
  /** 仅 user 消息：宿主事件里的 source.rpcId（= 发送 requestId），用于消费确认。 */
  readonly requestId?: string;
  /** 仅 error 消息：宿主终止错误的稳定代码。 */
  readonly code?: string;
}

export interface DailySessionMessagesPage {
  readonly sessionId: string;
  readonly messages: readonly DailySessionMessage[];
  readonly lastSeq: number;
}

export type DailyRunStage = "unconfirmed" | "consumed" | "completed" | "error";

export interface DailySessionSendAccepted {
  readonly admitted: true;
  readonly sessionId: string;
  readonly requestId: string;
  readonly message: string;
  readonly deduplicated: boolean;
  /**
   * 运行确认阶段：unconfirmed=只确认进了宿主会话队列，尚未看到 user/message 证据；
   * consumed=已看到该 requestId 被消费；completed=该轮已正常结束；error=该轮以错误终止。
   * 旧后端没有这两个字段（undefined）时仅按“已入队”旧语义处理，绝不推断为已开跑。
   */
  readonly runStage?: DailyRunStage;
  readonly runConfirmed?: boolean;
  readonly runCode?: string;
  readonly runMessage?: string;
}

export interface DailySessionOpenAccepted {
  readonly session: DailySessionTarget;
  readonly reused: boolean;
  readonly created: boolean;
}

export type DailyApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly aborted: boolean };

export const DAILY_SESSION_PATH = "/home/daily-session";
export const DAILY_SESSION_MESSAGES_PATH = "/home/daily-session/messages";
export const DAILY_SESSION_SEND_PATH = "/home/daily-session/send";
export const DAILY_SESSION_OPEN_PATH = "/home/daily-session/open";

/** 宿主 `REQUEST_ID_RE`：`^[A-Za-z0-9_.:-]{1,128}$`。 */
export const DAILY_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

let requestCounter = 0;

/** 生成本地唯一且符合宿主校验的 requestId（幂等重试由调用方复用同一个值）。 */
export function newDailyRequestId(prefix: "daily-open" | "daily-send" = "daily-send"): string {
  requestCounter = (requestCounter + 1) % 0xffffff;
  let random = "";
  for (let i = 0; i < 3; i += 1) {
    random += Math.floor(Math.random() * 0x100000000).toString(36);
  }
  const id = `${prefix}-${Date.now().toString(36)}-${requestCounter.toString(36)}-${random}`;
  return id.slice(0, 128);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function parseTarget(raw: unknown): DailySessionTarget | null {
  if (!isRecord(raw)) return null;
  const hostSessionId = nonEmptyString(raw.hostSessionId);
  const botId = nonEmptyString(raw.botId);
  if (!hostSessionId || !botId) return null;
  return {
    hostSessionId,
    title: typeof raw.title === "string" ? raw.title.trim() : "",
    botId,
  };
}

/** 把传输层失败结果转成统一形状（保留后端真实 message，区分主动取消）。 */
function failure<T>(result: { readonly code: string; readonly message: string }): DailyApiResult<T> {
  const aborted = result.code === "ABORTED";
  return {
    ok: false,
    code: result.code,
    message: aborted ? "请求已取消" : (result.message || "请求失败，请稍后重试"),
    aborted,
  };
}

/** 传输层异常不外泄：`fetchSuperfish` 在极端环境（无全局 fetch 等）抛出时统一按网络不可达返回。 */
async function callSuperfish<T>(path: string, init: FetchSuperfishInit): Promise<FetchResult<T>> {
  try {
    return await fetchSuperfish<T>(path, init);
  } catch {
    return { ok: false, code: "NETWORK_UNREACHABLE", message: "无法连接本地服务，请确认 DSH 正在运行" };
  }
}

function parseMessages(raw: unknown): readonly DailySessionMessage[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DailySessionMessage[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return null;
    const id = nonEmptyString(item.id);
    const role = item.role === "user" || item.role === "assistant" || item.role === "error" ? item.role : null;
    const seq = nonNegativeInt(item.seq);
    const text = typeof item.text === "string" ? item.text : null;
    if (!id || !role || seq === null || text === null) return null;
    const toolCountRaw = item.toolCount;
    let toolCount: number | undefined;
    if (toolCountRaw !== undefined && toolCountRaw !== null) {
      const parsedToolCount = nonNegativeInt(toolCountRaw);
      if (parsedToolCount === null) return null;
      toolCount = parsedToolCount;
    }
    const requestId = role === "user" ? nonEmptyString(item.requestId) : "";
    const code = role === "error" ? nonEmptyString(item.code) : "";
    if (item.requestId !== undefined && item.requestId !== null && typeof item.requestId !== "string") return null;
    if (item.code !== undefined && item.code !== null && typeof item.code !== "string") return null;
    out.push({
      id,
      seq,
      role,
      text,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : "",
      ...(toolCount !== undefined ? { toolCount } : {}),
      ...(requestId ? { requestId } : {}),
      ...(code ? { code } : {}),
    });
  }
  return out;
}

/** 按 seq 升序并按 `seq + id` 去重（宿主增量窗口重叠时也不重复渲染）。 */
export function normalizeDailyMessages(messages: readonly DailySessionMessage[]): DailySessionMessage[] {
  const seen = new Set<string>();
  const out: DailySessionMessage[] = [];
  for (const message of [...messages].sort((a, b) => a.seq - b.seq)) {
    const key = `${message.seq}\u0000${message.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(message);
  }
  return out;
}

/** GET /home/daily-session —— 只读查询当前可用的旗舰普通会话；无会话返回 null（绝不建会话）。 */
export async function fetchDailySession(
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<DailyApiResult<DailySessionTarget | null>> {
  const result = await callSuperfish<unknown>(DAILY_SESSION_PATH, {
    signal: options.signal,
    timeoutMs: options.timeoutMs ?? 15000,
  });
  if (!result.ok) return failure(result);
  const data = result.data;
  if (!isRecord(data) || !("session" in data)) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "日常会话返回格式异常，请稍后重试。", aborted: false };
  }
  if (data.session === null) return { ok: true, data: null };
  const target = parseTarget(data.session);
  if (!target) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "日常会话目标信息不完整，请稍后重试。", aborted: false };
  }
  return { ok: true, data: target };
}

/** GET /home/daily-session/messages?sessionId=&after=&limit= —— 首屏（无 after）与增量（after）。 */
export async function fetchDailyMessages(input: {
  readonly sessionId: string;
  readonly after?: number;
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<DailyApiResult<DailySessionMessagesPage>> {
  const sessionId = nonEmptyString(input.sessionId);
  if (!sessionId) {
    return { ok: false, code: "DAILY_SESSION_INVALID_TARGET", message: "缺少要读取的日常会话目标。", aborted: false };
  }
  const params = new URLSearchParams();
  params.set("sessionId", sessionId);
  if (typeof input.after === "number" && Number.isFinite(input.after)) {
    params.set("after", String(Math.max(-1, Math.floor(input.after))));
  }
  if (typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0) {
    params.set("limit", String(Math.min(100, Math.floor(input.limit))));
  }
  const result = await callSuperfish<unknown>(`${DAILY_SESSION_MESSAGES_PATH}?${params.toString()}`, {
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 15000,
  });
  if (!result.ok) return failure(result);
  const data = result.data;
  if (!isRecord(data)) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "消息返回格式异常，请稍后重试。", aborted: false };
  }
  const echoed = nonEmptyString(data.sessionId);
  if (echoed !== sessionId) {
    return {
      ok: false,
      code: "DAILY_SESSION_TARGET_MISMATCH",
      message: "返回的消息不属于当前会话目标，已忽略。",
      aborted: false,
    };
  }
  const messages = parseMessages(data.messages);
  const lastSeq = typeof data.lastSeq === "number" && Number.isFinite(data.lastSeq) && data.lastSeq >= -1
    ? Math.floor(data.lastSeq)
    : null;
  if (!messages || lastSeq === null) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "消息返回格式异常，请稍后重试。", aborted: false };
  }
  return { ok: true, data: { sessionId, messages: normalizeDailyMessages(messages), lastSeq } };
}

/**
 * POST /home/daily-session/send —— 仅由用户显式发送触发。
 * 只有 `admitted === true` 且 `sessionId`、`requestId` 与本次请求完全匹配才算入队成功。
 */
export async function sendDailyMessage(input: {
  readonly sessionId: string;
  readonly text: string;
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<DailyApiResult<DailySessionSendAccepted>> {
  const sessionId = nonEmptyString(input.sessionId);
  const requestId = nonEmptyString(input.requestId);
  const text = input.text.trim();
  if (!sessionId || !text || !DAILY_REQUEST_ID_RE.test(requestId)) {
    return { ok: false, code: "DAILY_SESSION_INVALID_REQUEST", message: "发送参数不完整，请重试。", aborted: false };
  }
  const result = await callSuperfish<unknown>(DAILY_SESSION_SEND_PATH, {
    ...jsonRequestInit({ sessionId, text, requestId }, "POST"),
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 35000,
  });
  if (!result.ok) return failure(result);
  const data = result.data;
  if (!isRecord(data)) {
    return { ok: false, code: "DAILY_SESSION_NOT_ADMITTED", message: "宿主没有确认入队，消息未送入会话。", aborted: false };
  }
  const echoedSession = nonEmptyString(data.sessionId);
  const echoedRequest = nonEmptyString(data.requestId);
  if (data.admitted !== true || echoedSession !== sessionId || echoedRequest !== requestId) {
    return {
      ok: false,
      code: "DAILY_SESSION_NOT_ADMITTED",
      message: "宿主回执与当前会话或请求不匹配，消息未确认入队。",
      aborted: false,
    };
  }
  const RUN_STAGES: readonly DailyRunStage[] = ["unconfirmed", "consumed", "completed", "error"];
  let runStage: DailyRunStage | undefined;
  if (data.runStage !== undefined && data.runStage !== null) {
    if (typeof data.runStage !== "string" || !RUN_STAGES.includes(data.runStage as DailyRunStage)) {
      return {
        ok: false,
        code: "DAILY_SESSION_BAD_PAYLOAD",
        message: "发送回执的运行阶段不可识别，不能当作成功。",
        aborted: false,
      };
    }
    runStage = data.runStage as DailyRunStage;
  }
  if (data.runConfirmed !== undefined && data.runConfirmed !== null && typeof data.runConfirmed !== "boolean") {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "发送回执的运行确认字段异常。", aborted: false };
  }
  return {
    ok: true,
    data: {
      admitted: true,
      sessionId,
      requestId,
      message: typeof data.message === "string" ? data.message : "",
      deduplicated: data.deduplicated === true,
      ...(runStage !== undefined ? { runStage, runConfirmed: data.runConfirmed === true } : {}),
      ...(typeof data.runCode === "string" && data.runCode.trim() ? { runCode: data.runCode.trim() } : {}),
      ...(typeof data.runMessage === "string" && data.runMessage.trim() ? { runMessage: data.runMessage.trim() } : {}),
    },
  };
}

/** POST /home/daily-session/open —— 仅在用户显式点击「开启日常会话」时调用。 */
export async function openDailySession(input: {
  readonly requestId: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}): Promise<DailyApiResult<DailySessionOpenAccepted>> {
  const requestId = nonEmptyString(input.requestId);
  if (!DAILY_REQUEST_ID_RE.test(requestId)) {
    return { ok: false, code: "DAILY_SESSION_INVALID_REQUEST", message: "开启参数不完整，请重试。", aborted: false };
  }
  const result = await callSuperfish<unknown>(DAILY_SESSION_OPEN_PATH, {
    ...jsonRequestInit({ requestId }, "POST"),
    signal: input.signal,
    timeoutMs: input.timeoutMs ?? 35000,
  });
  if (!result.ok) return failure(result);
  const data = result.data;
  if (!isRecord(data)) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "开启会话的返回格式异常，请稍后重试。", aborted: false };
  }
  if (typeof data.requestId !== "string" || data.requestId.trim() === "") {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "开启回执缺少有效 requestId，已忽略。", aborted: false };
  }
  if (data.requestId !== requestId) {
    return { ok: false, code: "DAILY_SESSION_REQUEST_MISMATCH", message: "开启回执与当前请求不匹配，已忽略。", aborted: false };
  }
  const fromNested = parseTarget(data.session);
  const fromTop = parseTarget({
    hostSessionId: data.hostSessionId ?? data.sessionId,
    title: data.title,
    botId: data.botId,
  });
  const target = fromNested ?? fromTop;
  if (!target) {
    return { ok: false, code: "DAILY_SESSION_BAD_PAYLOAD", message: "开启会话的返回缺少有效目标，请稍后重试。", aborted: false };
  }
  return { ok: true, data: { session: target, reused: data.reused === true, created: data.created === true } };
}
