/**
 * 日常总控直连旗舰「超级肥鱼」宿主会话的后端受控 HTTP 桥
 * （`src/host/routes/self-daily-session-routes.ts`）。
 *
 * 浏览器完整 URL 前缀与现有面板一致：`/superfish/api`（`deps.prefix` / `DEFAULT_PANEL_API_PREFIX`）。
 * `parseSafeSubpath` 剥掉 `deps.prefix` 后，本模块只处理以下四个 `rctx.subpath`：
 *   GET  /home/daily-session            -> { session: null | { hostSessionId, title, botId } }
 *   GET  /home/daily-session/messages   -> { sessionId, messages, lastSeq }
 *   POST /home/daily-session/send       -> { admitted: true, sessionId, requestId, runStage, runConfirmed, ... }
 *   POST /home/daily-session/open       -> 复用已有或显式创建旗舰会话（单飞 + 幂等）
 *
 * 安全边界：
 *  - 四个端点第一关一律 `rctx.requireOwner()`，非 owner 不触碰任何 DB/宿主服务，不泄露会话存在性。
 *  - 目标只能是 `is_flagship=1 AND status='active' AND kind='agent'` 旗舰 BOT 在本 DSH 宿主上的
 *    普通根会话（与客户端 `stage-n1/shell/sessionTarget.ts::isDefaultSelfSessionCandidate` 同一契约）：
 *    host='dsh'、status IN ('active','idle')、closed_at/close_reason 为空、host_archived=0、
 *    host_blank=0 或 session_key='daily:flagship'（本端点新建的日常会话带该持久非项目标记，空白期仍可发现/发送）、
 *    is_analyst=0、COALESCE(project_id,'')=''、COALESCE(stream_id,'')=''、parent_session_uid IS NULL、
 *    session_id 非空、排除房间/协作 session_key 与 `sf_project_memberships` 活跃岗位会话。
 *    **不再按可变标题「超级肥鱼 · 日常」排除既有旗舰宿主会话**；该标题只用于本端点新建会话时的命名。
 *    候选必须同时在宿主 `sessionController.list` / `state` 上真实存在、未归档、非子代理；
 *    发现按最近活跃（last_seen_at/opened_at DESC）选择，读取/发送/打开/刷新共用同一契约。
 *  - 只提取真实用户文本与助手最终文本（`type === "text"` 块），绝不回传系统提示词、注入上下文、
 *    思考流、工具参数/结果或原始 `stream`。
 *  - 投递先走真实模型预检（优先复用 SteeringDispatcher.promptSession），回执只承诺“进入会话队列”；
 *    `runStage/runConfirmed` 只由真实 `user/message.source.rpcId` 及其后的 `turn/end` 核实
 *    （`agent/inbox/spliced`、dispatcher `delivered` 只是入队，不升 consumed），未观察到即标 unconfirmed，
 *    绝不把 controller.prompt 的原始 accepted 当成“已开跑/可运行”。
 */
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readArchivedSessionSet, safeService, type HostContextLike } from "../host-ctx.ts";
import type { RouteContext } from "../route-helpers.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import {
  detectSubagentFromHostRecord,
  hostRecordMatchesSessionId,
} from "../../app/host-session-identity.ts";
import { nextId } from "../../domain/ids.ts";
import { DAILY_FLAGSHIP_SESSION_KEY } from "../../domain/storage-port.ts";

export const DAILY_SESSION_TITLE = "超级肥鱼 · 日常";
const BASE_SUBPATH = "/home/daily-session";
const SEND_TIMEOUT_MS = 30_000;
const HOST_PROBE_TIMEOUT_MS = 10_000;
const READ_WINDOW_EVENTS = 2_000;
const CANDIDATE_POOL_SIZE = 20;
const IDEMPOTENCY_MAP_CAPACITY = 1_000; // >= 500，且严格有界（FIFO 淘汰最老项）
const MAX_TEXT_CHARS = 20_000;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

interface FlagshipBotRow {
  readonly botId: string;
  readonly name: string;
}

interface FlagshipSessionRow {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly botId: string;
  readonly title: string;
  readonly status: string;
}

interface PublicDailySession {
  readonly hostSessionId: string;
  readonly title: string;
  readonly botId: string;
}

type DailyRunStage = "unconfirmed" | "consumed" | "completed" | "error";

interface DailyPromptRunState {
  readonly runStage: DailyRunStage;
  readonly runConfirmed: boolean;
  readonly runCode?: string;
  readonly runMessage?: string;
}

interface SessionMessageItem {
  readonly id: string;
  readonly seq: number;
  readonly role: "user" | "assistant" | "error";
  readonly text: string;
  readonly createdAt: string;
  readonly toolCount?: number;
  /** 仅 user 消息：宿主回执里的 rpcId（= 发送 requestId），用于精确核实消费进度。 */
  readonly requestId?: string;
  /** 仅 error 消息：宿主终止错误的稳定代码。 */
  readonly code?: string;
}

interface SessionControllerPort {
  list?(request?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
  state?(request: { readonly sessionId: string }, signal?: AbortSignal): Promise<unknown> | unknown;
  prompt?(request: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
  create?(request: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | unknown;
  rename?(request: { readonly sessionId: string; readonly title: string }, signal?: AbortSignal): Promise<unknown> | unknown;
  resolveAgent?(sessionId: string, signal?: AbortSignal): Promise<unknown> | unknown;
}

/** 同一 HTTP 请求内共享的宿主 list 探测结果（每次请求新建，避免跨请求陈旧快照）。 */
interface HostProbe {
  listPromise?: Promise<readonly unknown[] | null>;
  /** 本请求里是否出现过宿主探测故障（区别于“确实没有可用会话/会话不存在”）。 */
  probeFailed?: boolean;
}

interface HostSessionHandlePort {
  readonly persistedEventCount?: unknown;
  readonly eventCount?: unknown;
  readonly header?: { readonly persistedEventCount?: unknown; readonly eventCount?: unknown } | null;
  read?(offset?: number, length?: number): Promise<unknown> | unknown;
  readEvents?(start?: number, endExclusive?: number): Promise<unknown> | unknown;
  getEvents?(start?: number, endExclusive?: number): Promise<unknown> | unknown;
  readonly events?: unknown;
  close?(): Promise<void> | void;
}

interface SessionPersistencePort {
  open?(sessionId: string, mode?: string): Promise<HostSessionHandlePort | null | undefined> | HostSessionHandlePort | null | undefined;
  stat?(sessionId: string): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined;
}

interface SessionQueryPort {
  observeSession?(sessionId: string, options?: { readonly projectionMode?: string }): Promise<Record<string, unknown> | null | undefined> | Record<string, unknown> | null | undefined;
}

type ActionOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

interface IdempotencyEntry<T> {
  readonly sessionKey: string; // send 用于绑定 sessionId+text，open 固定 ""
  readonly promise: Promise<ActionOutcome<T>>;
}

interface DepsIdempotencyMaps {
  readonly send: Map<string, IdempotencyEntry<SendData>>;
  readonly open: Map<string, IdempotencyEntry<Record<string, unknown>>>;
  /** 不同 requestId 的并发 /open 共用同一次发现+创建（单飞），完成后立即释放。 */
  openInFlight?: Promise<ActionOutcome<OpenCore>> | null;
}

/** 进程内按面板 deps 隔离的有界幂等表（生产 routeDeps 为单例 -> 等价进程内 Map，容量 1000 >= 500）。 */
const idempotencyByDeps = new WeakMap<object, DepsIdempotencyMaps>();

function mapsFor(deps: object): DepsIdempotencyMaps {
  let found = idempotencyByDeps.get(deps);
  if (!found) {
    found = { send: new Map(), open: new Map() };
    idempotencyByDeps.set(deps, found);
  }
  return found;
}

function touchBoundedMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.set(key, value);
  while (map.size > IDEMPOTENCY_MAP_CAPACITY) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function exactCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function firstExactCount(values: readonly unknown[]): number | null {
  for (const v of values) {
    const c = exactCount(v);
    if (c !== null) return c;
  }
  return null;
}

function makeTimeoutSignal(timeoutMs: number): { readonly controller: AbortController; readonly cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`daily-session operation timed out after ${timeoutMs}ms`));
    } catch {
      try { controller.abort(); } catch { /* ignore */ }
    }
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  return { controller, cleanup: () => clearTimeout(timer) };
}

/** 错误 message 脱敏：去堆栈行、去 Windows/POSIX 绝对路径、去 Bearer/密钥样式与长 hex，限长。 */
function sanitizeHostError(err: unknown, fallback: string): string {
  let raw = "";
  if (err instanceof Error && typeof err.message === "string") raw = err.message;
  else if (typeof err === "string") raw = err;
  else if (isRecord(err) && typeof err.message === "string") raw = err.message;

  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^at\s+/i.test(line));
  let text = lines[0] ?? "";

  text = text
    .replace(/file:\/\/[^\s"'<>]+/gi, "[路径]")
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, "[路径]")
    .replace(/(^|[\s(（])\/(?:[\w.-]+\/)+[\w.-]+/g, "$1[路径]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已脱敏]")
    .replace(/\b(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "$1=[已脱敏]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[已脱敏]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (text.length > 240) text = `${text.slice(0, 239)}…`;
  return text || fallback;
}

// ── 旗舰 BOT 与普通 1对1 会话查询（严格使用真实迁移列名） ─────────────────────

function findFlagshipBot(deps: RouteContext["deps"]): FlagshipBotRow | null {
  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    try {
      const row = db
        .prepare("SELECT bot_id, name FROM sf_bots WHERE is_flagship = 1 AND status = 'active' AND COALESCE(kind, 'agent') = 'agent' LIMIT 1")
        .get();
      if (row && nonEmptyString(row.bot_id)) {
        return { botId: String(row.bot_id), name: String(row.name ?? "超级肥鱼") };
      }
      return null;
    } catch {
      try {
        const row = db
          .prepare("SELECT bot_id, name FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1")
          .get();
        if (row && nonEmptyString(row.bot_id)) {
          return { botId: String(row.bot_id), name: String(row.name ?? "超级肥鱼") };
        }
        return null;
      } catch { /* fall through to engine */ }
    }
  }

  const engine = deps.engine as unknown as { listBots?: () => unknown };
  try {
    if (typeof engine?.listBots === "function") {
      const res = engine.listBots() as { ok?: boolean; data?: unknown } | null;
      const list = Array.isArray(res) ? res : res && res.ok !== false && Array.isArray(res.data) ? res.data : [];
      for (const raw of list) {
        if (!isRecord(raw)) continue;
        if (raw.isFlagship === true && raw.status === "active" && nonEmptyString(raw.botId)) {
          return { botId: String(raw.botId), name: String(raw.name ?? "超级肥鱼") };
        }
      }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 普通 1对1 会话 SQL 谓词（别名 s）：
 * 真实列来源：
 *  - 0001_v21_control.sql: host, session_id, session_key, bot_id, parent_session_uid, status, closed_at, opened_at, last_seen_at, stream_id
 *  - 0002_v22_project_governance.sql: is_analyst
 *  - 0009_v28_session_visibility.sql: host_archived
 *  - host_blank（会话可见性同步列）、close_reason（关闭原因）
 *  - 0004_v24_project_roles_and_steering.sql: sf_project_memberships(session_uid, role, status)
 * 身份契约只描述“旗舰本 DSH 宿主上的普通根会话”，不包含任何标题条件（标题可被用户随时改名）。
 */
const ORDINARY_SESSION_WHERE = `
  s.bot_id = ?
  AND s.host = 'dsh'
  AND s.status IN ('active', 'idle')
  AND s.closed_at IS NULL
  AND COALESCE(s.close_reason, '') = ''
  AND COALESCE(s.host_archived, 0) = 0
  AND (COALESCE(s.host_blank, 0) = 0 OR COALESCE(s.session_key, '') = '${DAILY_FLAGSHIP_SESSION_KEY}')
  AND COALESCE(s.is_analyst, 0) = 0
  AND COALESCE(s.project_id, '') = ''
  AND COALESCE(s.stream_id, '') = ''
  AND s.parent_session_uid IS NULL
  AND s.session_id IS NOT NULL AND length(trim(s.session_id)) > 0
  AND (s.session_key IS NULL OR (
       s.session_key NOT LIKE 'room:%'
    AND s.session_key NOT LIKE 'steering:%'
    AND s.session_key NOT LIKE 'partner-saga:%'
    AND s.session_key NOT LIKE 'saga:%'
    AND s.session_key NOT LIKE 'group:%'))
  AND NOT EXISTS (
    SELECT 1 FROM sf_project_memberships m
    WHERE m.session_uid = s.session_uid
      AND m.status = 'active'
      AND m.role IN ('pm', 'leader', 'worker')
  )`;

const ORDINARY_SESSION_WHERE_NO_MEMBERSHIP = `
  s.bot_id = ?
  AND s.host = 'dsh'
  AND s.status IN ('active', 'idle')
  AND s.closed_at IS NULL
  AND COALESCE(s.close_reason, '') = ''
  AND COALESCE(s.host_archived, 0) = 0
  AND (COALESCE(s.host_blank, 0) = 0 OR COALESCE(s.session_key, '') = '${DAILY_FLAGSHIP_SESSION_KEY}')
  AND COALESCE(s.is_analyst, 0) = 0
  AND COALESCE(s.project_id, '') = ''
  AND COALESCE(s.stream_id, '') = ''
  AND s.parent_session_uid IS NULL
  AND s.session_id IS NOT NULL AND length(trim(s.session_id)) > 0
  AND (s.session_key IS NULL OR (
       s.session_key NOT LIKE 'room:%'
    AND s.session_key NOT LIKE 'steering:%'
    AND s.session_key NOT LIKE 'partner-saga:%'
    AND s.session_key NOT LIKE 'saga:%'
    AND s.session_key NOT LIKE 'group:%'))`;

const SESSION_SELECT_COLS = `s.session_uid AS sessionUid, s.session_id AS hostSessionId,
  s.bot_id AS botId, COALESCE(s.title, '') AS title, s.status AS status`;

function mapSessionRow(raw: Record<string, unknown>): FlagshipSessionRow | null {
  const hostSessionId = nonEmptyString(raw.hostSessionId);
  const botId = nonEmptyString(raw.botId);
  if (!hostSessionId || !botId) return null;
  return {
    sessionUid: String(raw.sessionUid ?? ""),
    hostSessionId,
    botId,
    title: typeof raw.title === "string" ? raw.title : "",
    status: String(raw.status ?? ""),
  };
}

function isOrdinarySessionView(view: Record<string, unknown>): boolean {
  if (view.host !== "dsh") return false;
  if (view.status !== "active" && view.status !== "idle") return false;
  if (view.closedAt !== null && view.closedAt !== undefined) return false;
  if (nonEmptyString(view.closeReason)) return false;
  if (view.hostArchived === true || Number(view.hostArchived) === 1) return false;
  const key = typeof view.sessionKey === "string" ? view.sessionKey : "";
  // A freshly created flagship daily session can be mirrored as host-blank before its first
  // message; its explicit persistent marker keeps it discoverable/sendable. Ordinary blank
  // sessions remain excluded.
  if ((view.hostBlank === true || Number(view.hostBlank) === 1) && key !== DAILY_FLAGSHIP_SESSION_KEY) return false;
  if (view.parentSessionUid !== null && view.parentSessionUid !== undefined && view.parentSessionUid !== "") return false;
  if (view.isAnalyst === true || Number(view.isAnalyst) === 1) return false;
  if (view.projectId !== null && view.projectId !== undefined && String(view.projectId) !== "") return false;
  if (view.projectKey !== null && view.projectKey !== undefined && String(view.projectKey) !== "") return false;
  if (view.streamId !== null && view.streamId !== undefined && String(view.streamId) !== "") return false;
  if (/^(room|steering|partner-saga|saga|group):/i.test(key)) return false;
  const sid = nonEmptyString(view.sessionId);
  return sid.length > 0;
}

function listOrdinarySessionsForBot(deps: RouteContext["deps"], botId: string): FlagshipSessionRow[] {
  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    const attempts: Array<{ where: string; extraParams: unknown[] }> = [
      { where: ORDINARY_SESSION_WHERE, extraParams: [] },
      { where: ORDINARY_SESSION_WHERE_NO_MEMBERSHIP, extraParams: [] },
    ];
    for (const attempt of attempts) {
      try {
        const rows = db
          .prepare(
            `SELECT ${SESSION_SELECT_COLS} FROM sf_sessions s
             WHERE ${attempt.where}
             ORDER BY COALESCE(s.last_seen_at, s.opened_at) DESC, s.opened_at DESC, s.session_uid ASC
             LIMIT ${CANDIDATE_POOL_SIZE}`,
          )
          .all(botId, ...attempt.extraParams);
        const mapped: FlagshipSessionRow[] = [];
        for (const r of rows) {
          const item = mapSessionRow(r);
          if (item) mapped.push(item);
        }
        return mapped;
      } catch { /* try next fallback */ }
    }
  }

  // engine 只读回退（controlDb 未注入时）
  const engine = deps.engine as unknown as {
    listSessionsByBot?: (id: string) => unknown;
    findMembershipsBySessionUid?: (uid: string) => unknown;
  };
  try {
    if (typeof engine?.listSessionsByBot !== "function") return [];
    const res = engine.listSessionsByBot(botId) as { ok?: boolean; data?: unknown } | null;
    const list = Array.isArray(res) ? res : res && res.ok !== false && Array.isArray(res.data) ? res.data : [];
    const out: FlagshipSessionRow[] = [];
    const recencyOf = (raw: Record<string, unknown>): string => {
      const last = raw.lastSeenAt ?? raw.openedAt;
      return typeof last === "string" ? last : "";
    };
    const sortable: Array<{ readonly item: FlagshipSessionRow; readonly recency: string }> = [];
    for (const raw of list) {
      if (!isRecord(raw) || raw.botId !== botId || !isOrdinarySessionView(raw)) continue;
      if (typeof engine.findMembershipsBySessionUid === "function" && nonEmptyString(raw.sessionUid)) {
        try {
          const mres = engine.findMembershipsBySessionUid(String(raw.sessionUid)) as { ok?: boolean; data?: unknown } | null;
          const memberships = mres && mres.ok !== false && Array.isArray(mres.data) ? mres.data : [];
          const activeSeat = memberships.some(
            (m) => isRecord(m) && m.status === "active" && (m.role === "pm" || m.role === "leader" || m.role === "worker"),
          );
          if (activeSeat) continue;
        } catch { /* membership lookup optional */ }
      }
      const item = mapSessionRow({
        sessionUid: raw.sessionUid,
        hostSessionId: raw.sessionId,
        botId: raw.botId,
        title: raw.title,
        status: raw.status,
      });
      if (item) sortable.push({ item, recency: recencyOf(raw) });
    }
    // 与 SQL 路径同口径：最近活跃者优先（COALESCE(last_seen_at, opened_at) DESC，再按 uid 稳定排序）
    sortable.sort((a, b) => b.recency.localeCompare(a.recency) || a.item.sessionUid.localeCompare(b.item.sessionUid));
    for (const entry of sortable) out.push(entry.item);
    return out;
  } catch {
    return [];
  }
}

function findOrdinarySessionByTargetId(
  deps: RouteContext["deps"],
  botId: string,
  sessionId: string,
): FlagshipSessionRow | null {
  const clean = sessionId.trim();
  if (!clean || clean.length > 200) return null;
  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    for (const where of [ORDINARY_SESSION_WHERE, ORDINARY_SESSION_WHERE_NO_MEMBERSHIP]) {
      try {
        const row = db
          .prepare(
            `SELECT ${SESSION_SELECT_COLS} FROM sf_sessions s
             WHERE ${where} AND (s.session_id = ? OR s.session_uid = ?)
             LIMIT 1`,
          )
          .get(botId, clean, clean);
        if (!row) return null;
        return mapSessionRow(row);
      } catch { /* try next */ }
    }
  }

  const all = listOrdinarySessionsForBot(deps, botId);
  return all.find((s) => s.hostSessionId === clean || s.sessionUid === clean) ?? null;
}

// ── 宿主侧存在性 / 未归档 / 非子代理核实 ──────────────────────────────────────

async function verifyHostSessionUsable(
  ctx: HostContextLike,
  controller: SessionControllerPort | null,
  hostSessionId: string,
  probe: HostProbe,
): Promise<{ readonly ok: boolean; readonly item?: Record<string, unknown> | null; readonly probeFailed?: boolean }> {
  try {
    const wsReg = safeService(ctx, "workspaceRegistry") as { readonly archivedSessionIds?: readonly unknown[] } | null;
    if (wsReg && readArchivedSessionSet(wsReg).has(hostSessionId)) {
      return { ok: false };
    }
  } catch { /* archived mirror best effort */ }

  if (!controller) return { ok: false, probeFailed: true };

  let listSucceeded = false;
  let listFailed = false;
  if (typeof controller.list === "function") {
    try {
      // 同一 HTTP 请求内只探测一次 sessionController.list，候选项再多也不重复往返宿主
      probe.listPromise ??= (async () => {
        const timed = makeTimeoutSignal(HOST_PROBE_TIMEOUT_MS);
        try {
          const raw = await controller.list!({}, timed.controller.signal);
          if (Array.isArray(raw)) return raw as readonly unknown[];
          if (isRecord(raw) && Array.isArray(raw.items)) return raw.items as readonly unknown[];
          return null;
        } finally {
          timed.cleanup();
        }
      })();
      const items = await probe.listPromise;
      if (items !== null) {
        listSucceeded = true;
        const found = items.find((it) => hostRecordMatchesSessionId(it, hostSessionId));
        if (found && isRecord(found)) {
          if (detectSubagentFromHostRecord(found).isSubagent) return { ok: false };
          if (found.archived === true || found.hostArchived === true) return { ok: false };
          if (isRecord(found.header) && found.header.archived === true) return { ok: false };
          // 新建后尚未写入首条消息的会话在宿主摘要里是 blank；身份契约以本地行 host_blank 为准，
          // 不退化为“标题/空白”二次筛选（否则刚创建的会话无法被同一契约发现）。
          return { ok: true, item: found };
        }
        // list 成功但未命中：若宿主同时提供 state，再用 state 兜底核实一次
      }
    } catch {
      listFailed = true;
      listSucceeded = false;
    }
  }

  if (typeof controller.state === "function") {
    const timed = makeTimeoutSignal(HOST_PROBE_TIMEOUT_MS);
    try {
      const st = await controller.state({ sessionId: hostSessionId }, timed.controller.signal);
      if (st !== null && st !== undefined && typeof st === "object") {
        return { ok: true, item: null };
      }
      return { ok: false, probeFailed: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const notFound = /not[-_ ]?found|不存在|no such session/i.test(msg);
      return { ok: false, probeFailed: listFailed || !notFound };
    } finally {
      timed.cleanup();
    }
  }

  // 没有 state 兜底时：list 成功未命中 = 会话确实不在可见集合；list 失败/缺失 = 探测失败。
  return { ok: false, probeFailed: !listSucceeded };
}

async function findBestActiveFlagshipSession(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  controller: SessionControllerPort | null,
  probe: HostProbe,
): Promise<{ readonly session: PublicDailySession | null; readonly probeFailed: boolean }> {
  const bot = findFlagshipBot(deps);
  if (!bot) return { session: null, probeFailed: false };
  const candidates = listOrdinarySessionsForBot(deps, bot.botId);
  let probeFailed = false;
  for (const candidate of candidates) {
    const check = await verifyHostSessionUsable(ctx, controller, candidate.hostSessionId, probe);
    if (!check.ok) {
      if (check.probeFailed) probeFailed = true;
      continue;
    }
    const hostTitle =
      check.item && isRecord(check.item.projections) && isRecord(check.item.projections.values)
        ? nonEmptyString(check.item.projections.values.title)
        : check.item && isRecord(check.item.header) && typeof check.item.header.title === "string"
          ? nonEmptyString(check.item.header.title)
          : check.item && typeof check.item.title === "string"
            ? nonEmptyString(check.item.title)
            : "";
    return {
      session: {
        hostSessionId: candidate.hostSessionId,
        title: candidate.title.trim() || hostTitle,
        botId: candidate.botId,
      },
      probeFailed,
    };
  }
  return { session: null, probeFailed };
}

async function resolveTargetForSessionId(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  controller: SessionControllerPort | null,
  rawSessionId: unknown,
  probe: HostProbe,
): Promise<
  | { readonly ok: true; readonly row: FlagshipSessionRow }
  | { readonly ok: false; readonly probeFailed?: boolean }
> {
  const sessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
  if (!sessionId || sessionId.length > 200) return { ok: false };
  const bot = findFlagshipBot(deps);
  if (!bot) return { ok: false };
  const row = findOrdinarySessionByTargetId(deps, bot.botId, sessionId);
  if (!row || row.botId !== bot.botId) return { ok: false };
  const check = await verifyHostSessionUsable(ctx, controller, row.hostSessionId, probe);
  if (!check.ok) return { ok: false, ...(check.probeFailed ? { probeFailed: true } : {}) };
  return { ok: true, row };
}

// ── 有界会话事件读取（参照 host-bridge.ts:585-654 安全模式，永不无参 read） ─────

const ASYNC_DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly asyncDispose?: symbol }).asyncDispose
  ?? Symbol.for("Symbol.asyncDispose");
const DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly dispose?: symbol }).dispose
  ?? Symbol.for("Symbol.dispose");

async function closeHandleQuietly(handle: HostSessionHandlePort | null): Promise<void> {
  if (!handle) return;
  try {
    const rec = handle as unknown as Record<PropertyKey, unknown>;
    if (typeof rec.close === "function") {
      await (rec.close as (this: unknown) => unknown).call(handle);
      return;
    }
    const viaSym = rec[ASYNC_DISPOSE_SYMBOL];
    if (typeof viaSym === "function") await (viaSym as (this: unknown) => unknown).call(handle);
  } catch { /* close best effort */ }
}

function releaseObservationQuietly(observed: unknown): void {
  if (!observed || (typeof observed !== "object" && typeof observed !== "function")) return;
  try {
    const rec = observed as Record<PropertyKey, unknown>;
    const viaSym = rec[DISPOSE_SYMBOL];
    if (typeof viaSym === "function") {
      (viaSym as (this: unknown) => unknown).call(observed);
      return;
    }
    if (typeof rec.dispose === "function") (rec.dispose as (this: unknown) => unknown).call(observed);
  } catch { /* release best effort */ }
}

function eventsFromReadResult(value: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value) && Array.isArray(value.events)) return value.events.filter(isRecord);
  return null;
}

function maxSeqOfEvents(events: readonly Record<string, unknown>[]): number | null {
  let maxSeq: number | null = null;
  for (const e of events) {
    const seq = typeof e.seq === "number" && Number.isFinite(e.seq) ? Math.floor(e.seq) : null;
    if (seq !== null && (maxSeq === null || seq > maxSeq)) maxSeq = seq;
  }
  return maxSeq;
}

async function readBoundedTailFromHandle(
  handle: HostSessionHandlePort & { read: NonNullable<HostSessionHandlePort["read"]> },
): Promise<{ events: Record<string, unknown>[]; total: number | null } | null> {
  const initial = eventsFromReadResult(await handle.read(0, READ_WINDOW_EVENTS));
  if (!initial) return null;
  if (initial.length < READ_WINDOW_EVENTS) {
    return { events: initial, total: inferTotalFromEvents(initial, initial.length) };
  }

  let lastPresent = READ_WINDOW_EVENTS - 1;
  let probeIndex = READ_WINDOW_EVENTS * 2;
  let firstMissing: number | null = null;
  for (let i = 0; i < 32; i += 1) {
    const probed = eventsFromReadResult(await handle.read(probeIndex, 1));
    if (!probed) return null;
    if (probed.length === 0) { firstMissing = probeIndex; break; }
    lastPresent = probeIndex;
    probeIndex *= 2;
  }
  if (firstMissing === null) {
    const start = Math.max(0, lastPresent + 1 - READ_WINDOW_EVENTS);
    const tail = eventsFromReadResult(await handle.read(start, READ_WINDOW_EVENTS)) ?? initial;
    return { events: tail.slice(-READ_WINDOW_EVENTS), total: inferTotalFromEvents(tail, null) };
  }

  let lo = lastPresent;
  let hi = firstMissing;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const probed = eventsFromReadResult(await handle.read(mid, 1));
    if (!probed) return null;
    if (probed.length > 0) lo = mid; else hi = mid;
  }
  const total = lo + 1;
  const start = Math.max(0, total - READ_WINDOW_EVENTS);
  const length = Math.min(READ_WINDOW_EVENTS, total);
  const tail = length > 0 ? eventsFromReadResult(await handle.read(start, length)) : [];
  return tail ? { events: tail, total } : null;
}

function inferTotalFromEvents(events: readonly Record<string, unknown>[], fallback: number | null): number | null {
  if (events.length === 0) return fallback;
  const lastSeq = exactCount(events[events.length - 1]?.seq);
  return lastSeq !== null ? lastSeq + 1 : fallback ?? events.length;
}

function windowBounds(total: number | null, seqHint: number | null): { start: number; end: number } {
  if (total !== null) {
    const end = total;
    const start = Math.max(0, total - READ_WINDOW_EVENTS);
    return { start, end };
  }
  const hintCount = seqHint !== null ? seqHint + 1 : READ_WINDOW_EVENTS;
  const end = Math.max(hintCount, READ_WINDOW_EVENTS);
  const start = Math.max(0, end - READ_WINDOW_EVENTS);
  return { start, end };
}

async function readSessionEvents(
  ctx: HostContextLike,
  hostSessionId: string,
): Promise<{ readonly events: Record<string, unknown>[]; readonly readOk: boolean }> {
  let events: Record<string, unknown>[] = [];
  let readOk = false;
  const persistence = safeService<SessionPersistencePort>(ctx, "sessionPersistence");
  let handle: HostSessionHandlePort | null = null;

  try {
    if (persistence && typeof persistence.open === "function") {
      try {
        handle = (await persistence.open(hostSessionId, "read")) ?? null;
      } catch {
        handle = null;
      }
      if (handle) {
        try {
          let total = firstExactCount([
            handle.persistedEventCount,
            handle.header?.persistedEventCount,
            handle.eventCount,
            handle.header?.eventCount,
          ]);
          if (total === null && typeof persistence.stat === "function") {
            try {
              const st = await persistence.stat(hostSessionId);
              if (isRecord(st)) {
                const hdr = isRecord(st.header) ? st.header : null;
                total = firstExactCount([st.eventCount, st.persistedEventCount, hdr?.eventCount, hdr?.persistedEventCount]);
              }
            } catch { /* bounded probe below */ }
          }

          if (typeof handle.read === "function") {
            if (total === 0) {
              events = [];
              readOk = true;
            } else if (total !== null) {
              const start = Math.max(0, total - READ_WINDOW_EVENTS);
              const length = Math.min(READ_WINDOW_EVENTS, total);
              if (length > 0) {
                const parsed = eventsFromReadResult(await handle.read(start, length));
                if (parsed) { events = parsed; readOk = true; }
              }
            } else {
              const bounded = await readBoundedTailFromHandle(
                handle as HostSessionHandlePort & { read: NonNullable<HostSessionHandlePort["read"]> },
              );
              if (bounded) { events = bounded.events; readOk = true; }
            }
          } else if (typeof handle.readEvents === "function" || typeof handle.getEvents === "function") {
            const { start, end } = windowBounds(total, null);
            const fn = (typeof handle.readEvents === "function" ? handle.readEvents : handle.getEvents)!;
            if (end > start) {
              const arr = await fn.call(handle, start, end);
              if (Array.isArray(arr)) {
                events = arr.filter(isRecord).slice(-READ_WINDOW_EVENTS);
                readOk = true;
              }
            } else {
              events = [];
              readOk = true;
            }
          } else if (Array.isArray(handle.events)) {
            events = handle.events.filter(isRecord).slice(-READ_WINDOW_EVENTS);
            readOk = true;
          }

          if (events.length > READ_WINDOW_EVENTS) events = events.slice(-READ_WINDOW_EVENTS);
          // 若句柄只给出了空数组但事件计数提示非空（或 seq 窗口异常），交给 sessionQuery 兜底
          const seqMax = maxSeqOfEvents(events);
          if (total !== null && total > 0 && events.length === 0 && seqMax === null) readOk = false;
        } catch {
          events = [];
          readOk = false;
        }
      }
    }

    if ((!readOk || events.length === 0)) {
      const query = safeService<SessionQueryPort>(ctx, "sessionQuery");
      if (query && typeof query.observeSession === "function") {
        let observed: Record<string, unknown> | null = null;
        try {
          try {
            observed = (await query.observeSession(hostSessionId, { projectionMode: "none" })) ?? null;
          } catch {
            observed = null;
          }
          if (observed) {
            const data = isRecord(observed.data) ? observed.data : null;
            const cursor = exactCount(observed.cursor);
            const total = firstExactCount([
              observed.persistedEventCount,
              observed.eventCount,
              data?.persistedEventCount,
              data?.eventCount,
              data?.seq,
            ]) ?? (cursor !== null ? (cursor < 0 ? 0 : cursor + 1) : null);
            let got = false;
            let obsEvents: Record<string, unknown>[] = [];
            const { start, end } = windowBounds(total, cursor);

            const readFn = data && typeof data.readEvents === "function"
              ? data.readEvents
              : typeof observed.readEvents === "function"
                ? observed.readEvents
                : null;
            if (readFn && end > start) {
              try {
                const raw = await (readFn as (this: unknown, a?: number, b?: number) => unknown).call(data && data.readEvents === readFn ? data : observed, start, end);
                if (Array.isArray(raw)) { obsEvents = raw.filter(isRecord); got = true; }
              } catch { /* fall through to observed.events */ }
            }
            if (!got && Array.isArray(observed.events)) {
              obsEvents = observed.events.filter(isRecord).slice(-READ_WINDOW_EVENTS);
              got = true;
            } else if (got && obsEvents.length === 0 && Array.isArray(observed.events) && observed.events.length > 0) {
              obsEvents = observed.events.filter(isRecord).slice(-READ_WINDOW_EVENTS);
            }
            if (got) {
              if (obsEvents.length > READ_WINDOW_EVENTS) obsEvents = obsEvents.slice(-READ_WINDOW_EVENTS);
              if (obsEvents.length > 0 || events.length === 0) {
                events = obsEvents;
                readOk = true;
              }
            }
          }
        } finally {
          releaseObservationQuietly(observed);
        }
      }
    }
  } finally {
    const closing = handle;
    handle = null;
    await closeHandleQuietly(closing);
  }

  return { events, readOk };
}

// ── 事件 -> 会话消息映射（仅真实用户文本与助手最终文本） ───────────────────────

function toIsoCreatedAt(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    try { return new Date(value).toISOString(); } catch { return ""; }
  }
  if (typeof value === "string" && value.trim() && !Number.isNaN(Date.parse(value))) {
    try { return new Date(value).toISOString(); } catch { return value.trim(); }
  }
  return "";
}

/** 只拼接 content 中 type === "text" 的文本块；reasoning / tool-call / 图片等一律不取。 */
function extractPlainTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function cleanVisibleText(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function isPureSystemReminder(text: string): boolean {
  return /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(text);
}

/** 宿主 turn/end reason → 可见终止错误；正常完成/纯 fork 合成结束返回 null。 */
function parseTerminalTurnReason(reason: unknown): { readonly code: string; readonly message: string } | null {
  if (!isRecord(reason)) return null;
  const kind = typeof reason.kind === "string" ? reason.kind.trim() : "";
  if (kind === "completed" || kind === "max-tokens" || kind === "forked") return null;
  if (kind === "error") {
    const error = isRecord(reason.error) ? reason.error : {};
    const code = nonEmptyString(error.code) || "TURN_ERROR";
    const message = nonEmptyString(error.message) || "目标会话回合运行失败";
    return { code, message };
  }
  if (kind === "aborted") {
    const cause = isRecord(reason.reason) ? reason.reason : {};
    const causeKind = nonEmptyString(cause.kind);
    return {
      code: "TURN_ABORTED",
      message: causeKind ? `目标会话回合已被中止（${causeKind}）` : "目标会话回合已被中止",
    };
  }
  if (kind === "blocked") return { code: "TURN_BLOCKED", message: "目标会话回合被阻塞，未正常完成" };
  if (kind === "interrupted") return { code: "TURN_INTERRUPTED", message: "目标会话回合被中断，未正常完成" };
  return { code: `TURN_${(kind || "UNKNOWN").toUpperCase()}`, message: `目标会话回合未正常完成（${kind || "unknown"}）` };
}

/** 从 user/message 事件里读 source（真实宿主在 data.source；测试/旧事件可能在 data.message.source）。 */
function eventMessageSource(data: Record<string, unknown>): Record<string, unknown> | null {
  const msg = isRecord(data.message) ? data.message : data;
  if (isRecord(msg.source)) return msg.source;
  if (isRecord(data.source)) return data.source;
  return null;
}

function mapEventsToMessages(events: readonly Record<string, unknown>[]): SessionMessageItem[] {
  const sorted = events
    .filter((e) => typeof e.seq === "number" && Number.isFinite(e.seq))
    .map((e): Record<string, unknown> & { seq: number } => ({ ...e, seq: Math.floor(e.seq as number) }))
    .sort((a, b) => (a.seq as number) - (b.seq as number));

  const out: SessionMessageItem[] = [];
  let pendingToolCalls = 0;

  for (const event of sorted) {
    const seq = event.seq as number;
    const type = typeof event.type === "string" ? event.type : "";
    const surfaceOp = event.surfaceOp;
    if (isRecord(surfaceOp) && surfaceOp.op === "replace") continue; // 跳过压缩改写替换的旧表面节点
    const data = isRecord(event.data) ? event.data : {};
    const createdAt = toIsoCreatedAt(event.time ?? event.createdAt);

    if (type === "tool/call") {
      pendingToolCalls += 1;
      continue;
    }

    if (type === "user/message") {
      const msg = isRecord(data.message) ? data.message : data;
      if (msg.role !== undefined && msg.role !== "user") continue;
      const source = isRecord(msg.source) ? msg.source : isRecord(data.source) ? data.source : null;
      // 真实人类输入 source.kind === 'user'；系统提醒/上下文注入/工具通知等非 user 来源一律跳过
      if (source && typeof source.kind === "string" && source.kind !== "user") continue;
      const text = cleanVisibleText(extractPlainTextBlocks(msg.content ?? data.content));
      if (!text || isPureSystemReminder(text)) continue;
      pendingToolCalls = 0;
      const id = nonEmptyString(msg.id) || `msg-${seq}`;
      const rpcId = source ? nonEmptyString(source.rpcId) : "";
      out.push({ id, seq, role: "user", text, createdAt, ...(rpcId ? { requestId: rpcId } : {}) });
      continue;
    }

    if (type === "turn/end") {
      const terminal = parseTerminalTurnReason(data.reason);
      if (terminal) {
        out.push({
          id: `turn-end-${seq}`,
          seq,
          role: "error",
          text: `运行未成功（${terminal.code}）：${terminal.message}`,
          createdAt,
          code: terminal.code,
        });
        pendingToolCalls = 0;
      }
      continue;
    }

    if (type === "assistant/message") {
      const msg = isRecord(data.message) ? data.message : data;
      if (msg.role !== undefined && msg.role !== "assistant") continue;
      // 绝不读 data.stream（原始流含思考与工具增量）；只取组装完成消息中的 text 块
      const text = cleanVisibleText(extractPlainTextBlocks(msg.content ?? data.content));
      if (!text) continue; // 纯工具调用中间步骤（无可见文本）不生成空气泡
      const id = nonEmptyString(msg.id) || `msg-${seq}`;
      out.push({ id, seq, role: "assistant", text, createdAt, toolCount: pendingToolCalls });
      pendingToolCalls = 0;
    }
    // 其余 system/message、developer/message、tool/result、assistant/attempt、request/* 等全部忽略
  }

  return out;
}

/**
 * 用宿主持久事件核实一次投递的真实运行进度：
 *  - 仅当观察到真实 `user/message` 中 `source.rpcId === requestId` 才认为被模型消费；
 *    `agent/inbox/spliced` 只是持久收件变更（DSH 0.4.1 SessionEventMap：inbox 的规范化增删事件），
 *    与 dispatcher 的 `delivered` 一样只代表入队，绝不升为 consumed；
 *  - 观察到该消息之后的 turn/end 终止错误 → error；正常完成 → completed；其余 → consumed；
 *  - 事件里没有任何该 requestId 的证据（含读不到事件）→ unconfirmed，绝不凭 prompt accepted 猜“已开跑”。
 */
async function inspectPromptRunState(
  ctx: HostContextLike,
  hostSessionId: string,
  requestId: string,
): Promise<DailyPromptRunState> {
  let events: Record<string, unknown>[] = [];
  let readOk = false;
  try {
    const read = await readSessionEvents(ctx, hostSessionId);
    events = read.events;
    readOk = read.readOk;
  } catch {
    return { runStage: "unconfirmed", runConfirmed: false };
  }
  if (!readOk) return { runStage: "unconfirmed", runConfirmed: false };
  const sorted: Array<Record<string, unknown> & { seq: number }> = events
    .filter((e) => typeof e.seq === "number" && Number.isFinite(e.seq))
    .map((e): Record<string, unknown> & { seq: number } => ({ ...e, seq: Math.floor(e.seq as number) }));
  sorted.sort((a, b) => a.seq - b.seq);

  let consumedSeq: number | null = null;
  for (const event of sorted) {
    const type = typeof event.type === "string" ? event.type : "";
    const data = isRecord(event.data) ? event.data : {};
    if (type === "user/message") {
      const source = eventMessageSource(data);
      if (source && nonEmptyString(source.rpcId) === requestId) {
        consumedSeq = event.seq;
        break;
      }
    }
  }
  if (consumedSeq === null) return { runStage: "unconfirmed", runConfirmed: false };

  for (const event of sorted) {
    if (event.seq <= consumedSeq) continue;
    const type = typeof event.type === "string" ? event.type : "";
    const data = isRecord(event.data) ? event.data : {};
    if (type === "turn/end") {
      const terminal = parseTerminalTurnReason(data.reason);
      if (terminal) {
        return { runStage: "error", runConfirmed: true, runCode: terminal.code, runMessage: terminal.message };
      }
      return { runStage: "completed", runConfirmed: true };
    }
  }
  return { runStage: "consumed", runConfirmed: true };
}

// ── 四个端点处理 ──────────────────────────────────────────────────────────────

function sessionIdParam(sp: URLSearchParams, key: string): string | null {
  const v = sp.get(key);
  if (v === null) return null;
  return v;
}

/** 标准 RouteContext 使用 sp；极简内存假 rctx 回退解析 req.url 或 query 字段。 */
function searchParamsOf(rctx: RouteContext): URLSearchParams {
  if (rctx.sp && typeof rctx.sp.get === "function") return rctx.sp;
  const rawQuery = (rctx as unknown as { query?: unknown }).query;
  if (rawQuery && typeof rawQuery === "object") {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(rawQuery as Record<string, unknown>)) {
      if (v !== undefined && v !== null) sp.set(k, String(v));
    }
    return sp;
  }
  const url = typeof rctx.req?.url === "string" ? rctx.req.url : "";
  const qIdx = url.indexOf("?");
  return new URLSearchParams(qIdx >= 0 ? url.slice(qIdx + 1) : "");
}

/** 标准 RouteContext 走 readJsonBodyOrReply；极简假 rctx 回退 readJsonBody / req.body / body。 */
async function readBodyObject(rctx: RouteContext): Promise<Record<string, unknown> | null> {
  if (typeof rctx.readJsonBodyOrReply === "function") {
    const parsed = await rctx.readJsonBodyOrReply();
    return parsed ? parsed.body : null;
  }
  if (typeof rctx.readJsonBody === "function" && rctx.req) {
    const res = await rctx.readJsonBody(rctx.req);
    if (!res.ok) {
      rctx.sendJson(res.status, false, null, { code: res.code, message: res.message });
      return null;
    }
    return res.body;
  }
  const direct = (isRecord(rctx.req) ? rctx.req.body : undefined) ?? (rctx as unknown as { body?: unknown }).body;
  if (direct === undefined) return {};
  if (isRecord(direct)) return direct;
  rctx.sendJson(400, false, null, { code: "INVALID_JSON", message: "请求体必须是 JSON 对象。" });
  return null;
}

function parseLimit(sp: URLSearchParams): number | null {
  const raw = sp.get("limit");
  if (raw === null || raw === "") return 50;
  if (!/^\d{1,6}$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return null;
  return Math.min(100, Math.max(1, n));
}

function parseAfter(sp: URLSearchParams): number | null | undefined {
  const raw = sp.get("after");
  if (raw === null || raw === "") return null;
  if (!/^-?\d{1,18}$/.test(raw)) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < -1) return undefined;
  return n;
}

async function handleGetSession(rctx: RouteContext, controller: SessionControllerPort | null, probe: HostProbe): Promise<void> {
  const found = await findBestActiveFlagshipSession(rctx.deps.ctx, rctx.deps, controller, probe);
  if (found.session === null && found.probeFailed) {
    rctx.sendJson(503, false, null, {
      code: "DAILY_SESSION_PROBE_FAILED",
      message: "暂时无法核实她的旗舰会话，请稍后重试。",
    });
    return;
  }
  rctx.sendJson(200, true, { session: found.session }, null);
}

async function handleGetMessages(
  rctx: RouteContext,
  controller: SessionControllerPort | null,
  probe: HostProbe,
): Promise<void> {
  const sp = searchParamsOf(rctx);
  const limit = parseLimit(sp);
  if (limit === null) {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_LIMIT", message: "limit 必须是正整数。" });
    return;
  }
  const after = parseAfter(sp);
  if (after === undefined) {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_CURSOR", message: "after 游标无效。" });
    return;
  }

  const target = await resolveTargetForSessionId(
    rctx.deps.ctx,
    rctx.deps,
    controller,
    sessionIdParam(sp, "sessionId"),
    probe,
  );
  if (!target.ok) {
    if (target.probeFailed) {
      rctx.sendJson(503, false, null, {
        code: "DAILY_SESSION_PROBE_FAILED",
        message: "暂时无法核实该会话是否可用，请稍后重试。",
      });
    } else {
      rctx.sendJson(403, false, null, {
        code: "DAILY_SESSION_NOT_FLAGSHIP",
        message: "目标会话不是超级肥鱼当前可用的普通会话。",
      });
    }
    return;
  }

  const hostSessionId = target.row.hostSessionId;
  const { events, readOk } = await readSessionEvents(rctx.deps.ctx, hostSessionId);
  if (!readOk) {
    rctx.sendJson(503, false, null, {
      code: "DAILY_SESSION_READ_UNAVAILABLE",
      message: "暂时无法读取该会话的历史消息，请稍后重试。",
    });
    return;
  }

  const allMessages = mapEventsToMessages(events);
  const maxEventSeq = maxSeqOfEvents(events);
  let messages: SessionMessageItem[];
  let lastSeq: number;

  if (after !== null) {
    const newer = allMessages.filter((m) => m.seq > after);
    messages = newer.slice(0, limit);
    lastSeq = newer.length > messages.length
      ? (messages[messages.length - 1]?.seq ?? after)
      : Math.max(after, maxEventSeq ?? after);
  } else {
    messages = allMessages.slice(-limit);
    lastSeq = maxEventSeq ?? (messages[messages.length - 1]?.seq ?? -1);
  }

  rctx.sendJson(200, true, { sessionId: hostSessionId, messages, lastSeq }, null);
}

type SendData = {
  admitted: true;
  sessionId: string;
  requestId: string;
  message: string;
  runStage: DailyRunStage;
  runConfirmed: boolean;
  runCode?: string;
  runMessage?: string;
};

interface DailyDispatcherPromptResult {
  readonly ok: boolean;
  readonly status?: string;
  readonly code?: string;
  readonly reason?: string;
  readonly requestId?: string;
  readonly hostSessionId?: string;
  readonly sessionSeq?: number | null;
}

/** SteeringDispatcher 的最窄结构端口（只用到的三个方法，便于真实对象与单测替身共用）。 */
interface DailyDispatcherPort {
  promptSession?(params: {
    readonly hostSessionId: string;
    readonly text: string;
    readonly mode?: "queue" | "steer";
    readonly timeoutMs?: number;
    readonly requestId?: string;
  }): Promise<DailyDispatcherPromptResult> | DailyDispatcherPromptResult;
  validateGeneralAgentPreset?(rawPresetId?: string | null): Promise<
    | { readonly ok: true; readonly presetId: string }
    | {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
        readonly availablePresets?: readonly string[];
      }
  >;
  getArchivedSessionIds?(): ReadonlySet<string>;
}

function dispatcherOf(deps: RouteContext["deps"]): DailyDispatcherPort | null {
  const raw = (deps as unknown as { readonly steeringDispatcher?: unknown }).steeringDispatcher;
  return raw && typeof raw === "object" ? (raw as DailyDispatcherPort) : null;
}

function buildSendData(input: { sessionId: string; requestId: string }, state: DailyPromptRunState): SendData {
  // message 只描述“进入会话队列”这一已确认事实；是否开跑由 runStage/runConfirmed 单列，绝不混写。
  return {
    admitted: true,
    sessionId: input.sessionId,
    requestId: input.requestId,
    message: "已送入超级肥鱼会话",
    runStage: state.runStage,
    runConfirmed: state.runConfirmed,
    ...(state.runCode ? { runCode: state.runCode } : {}),
    ...(state.runMessage ? { runMessage: state.runMessage } : {}),
  };
}

/**
 * 与 SteeringDispatcher.probeSessionModelReadiness 同等级的本地预检（仅在没有 dispatcher 的
 * 降级/单测环境使用）：resolveAgent → agent.model.current() → 宿主 LLM 目录。
 * 无法确认（verdict=unknown）不冒充可用，也不阻断 prompt；回执会保持未确认。
 */
async function probeModelReadinessLocal(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  controller: SessionControllerPort | null,
  hostSessionId: string,
  timeoutMs: number,
): Promise<{ readonly verdict: "ready" | "unknown" | "unavailable"; readonly code?: string; readonly reason?: string }> {
  if (!controller || typeof controller.resolveAgent !== "function") return { verdict: "unknown" };
  const timed = makeTimeoutSignal(Math.min(timeoutMs, 5_000));
  let resolved: unknown;
  try {
    resolved = await controller.resolveAgent(hostSessionId, timed.controller.signal);
  } catch {
    return { verdict: "unknown" };
  } finally {
    timed.cleanup();
  }
  const rec = isRecord(resolved) ? resolved : null;
  if (!rec || rec.error) return { verdict: "unknown" };
  const agent = isRecord(rec.agent) ? rec.agent : rec;
  const modelHandle = isRecord(agent.model) ? agent.model : null;
  if (!modelHandle || typeof modelHandle.current !== "function") return { verdict: "unknown" };
  let selection: unknown;
  try {
    selection = (modelHandle.current as () => unknown).call(modelHandle);
  } catch {
    return { verdict: "unknown" };
  }
  const sel = isRecord(selection) ? selection : null;
  const provider = sel ? nonEmptyString(sel.provider) : "";
  const model = sel ? nonEmptyString(sel.model) : "";
  if (!provider || !model) {
    return {
      verdict: "unavailable",
      code: "NO_MODEL",
      reason: "目标会话未选择模型或未配置可用模型，无法回复；消息未入队",
    };
  }
  const llmRaw = (deps as unknown as { readonly llm?: unknown }).llm ?? safeService<Record<string, unknown>>(ctx, "llm");
  const llm = isRecord(llmRaw) ? llmRaw : null;
  if (!llm) return { verdict: "unknown" };
  try {
    let available: boolean | null = null;
    if (typeof llm.isModelInCatalog === "function") {
      available = (await (llm.isModelInCatalog as (p: string, m: string) => unknown).call(llm, provider, model)) === true;
    } else if (typeof llm.listModels === "function") {
      const listed = await (llm.listModels as (p: string) => unknown).call(llm, provider);
      if (Array.isArray(listed)) {
        available = listed.some((entry) => {
          if (typeof entry === "string") return entry === model || entry === `${provider}/${model}`;
          if (isRecord(entry)) {
            const id = nonEmptyString(entry.id) || nonEmptyString(entry.model) || nonEmptyString(entry.name);
            return id === model;
          }
          return false;
        });
      }
    }
    if (available === false) {
      return {
        verdict: "unavailable",
        code: "MODEL_UNAVAILABLE",
        reason: `目标会话所选模型不可用：${provider}/${model}（不在宿主当前模型目录中，无法回复）；消息未入队`,
      };
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      verdict: "unavailable",
      code: "MODEL_UNAVAILABLE",
      reason: `无法确认目标会话模型可用：${provider}/${model}（${detail}）；消息未入队`,
    };
  }
  return { verdict: "ready" };
}

/** 宿主未确认入队时提取真实原因（reason / message / error(.message/.reason/.code) / code），统一脱敏限长。 */
function extractPromptRejectionReason(raw: unknown): string {
  const fallback = "宿主未确认接收入队（返回结果未标记 accepted）";
  const candidates: unknown[] = [];
  if (typeof raw === "string") {
    candidates.push(raw);
  } else if (isRecord(raw)) {
    candidates.push(raw.reason, raw.message);
    if (isRecord(raw.error)) {
      candidates.push(raw.error.message, raw.error.reason, raw.error.code);
    } else if (raw.error instanceof Error) {
      candidates.push(raw.error.message);
    } else {
      candidates.push(raw.error);
    }
    candidates.push(raw.code);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return sanitizeHostError(candidate, fallback);
    }
  }
  return fallback;
}

async function runSendPrompt(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  controller: SessionControllerPort | null,
  input: { sessionId: string; text: string; requestId: string },
): Promise<ActionOutcome<SendData>> {
  const dispatcher = dispatcherOf(deps);
  const archivedIds = dispatcher?.getArchivedSessionIds?.();
  if (archivedIds && archivedIds.has(input.sessionId)) {
    return { ok: false, status: 409, code: "DAILY_SESSION_ARCHIVED", message: "目标会话已归档，无法投递。" };
  }

  // 1) 生产路径：复用 SteeringDispatcher.promptSession —— 已含归档检查、真实模型预检、超时与规范化错误。
  if (dispatcher && typeof dispatcher.promptSession === "function") {
    let result: DailyDispatcherPromptResult;
    try {
      result = await dispatcher.promptSession({
        hostSessionId: input.sessionId,
        text: input.text,
        mode: "queue",
        requestId: input.requestId,
      });
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: "DAILY_SESSION_SEND_FAILED",
        message: sanitizeHostError(err, "消息送入超级肥鱼会话失败，请稍后重试"),
      };
    }
    if (!result || result.ok !== true) {
      const code = nonEmptyString(result?.code) || "DAILY_SESSION_SEND_FAILED";
      const unavailable = result?.status === "unavailable"
        || result?.status === "skipped"
        || /MODEL|NO_MODEL/.test(code);
      const status = code === "SESSION_ARCHIVED" ? 409 : unavailable ? 503 : 502;
      return {
        ok: false,
        status,
        code,
        message: sanitizeHostError(result?.reason, "消息送入超级肥鱼会话失败，请稍后重试"),
      };
    }
    // dispatcher 的 queued/delivered 都只说明 prompt 进入宿主收件/队列；真实消费只认
    // user/message.source.rpcId 的持久证据（inspectPromptRunState）。
    const state = await inspectPromptRunState(ctx, input.sessionId, input.requestId);
    return { ok: true, data: buildSendData(input, state) };
  }

  // 2) 降级路径：无 dispatcher 时，先做同等级模型预检，再调用宿主 controller.prompt。
  if (!controller || typeof controller.prompt !== "function") {
    return { ok: false, status: 503, code: "DAILY_SESSION_SEND_FAILED", message: "宿主会话服务暂不可用，消息未投递。" };
  }
  try {
    const archived = readArchivedSessionSet(safeService(ctx, "workspaceRegistry")).has(input.sessionId);
    if (archived) {
      return { ok: false, status: 409, code: "DAILY_SESSION_ARCHIVED", message: "目标会话已归档，无法投递。" };
    }
  } catch { /* archived mirror best effort */ }

  const preflight = await probeModelReadinessLocal(ctx, deps, controller, input.sessionId, SEND_TIMEOUT_MS);
  if (preflight.verdict === "unavailable") {
    return {
      ok: false,
      status: 503,
      code: preflight.code ?? "MODEL_UNAVAILABLE",
      message: preflight.reason ?? "目标会话无可用模型，无法回复；消息未入队",
    };
  }

  const { controller: ac, cleanup } = makeTimeoutSignal(SEND_TIMEOUT_MS);
  try {
    const raw = await controller.prompt(
      {
        requestId: input.requestId,
        sessionId: input.sessionId,
        mode: "queue",
        content: [{ type: "text", text: input.text }],
      },
      ac.signal,
    );
    if (raw === true || (isRecord(raw) && raw.accepted === true && raw.ok !== false)) {
      const state = await inspectPromptRunState(ctx, input.sessionId, input.requestId);
      return { ok: true, data: buildSendData(input, state) };
    }
    return {
      ok: false,
      status: 502,
      code: "DAILY_SESSION_SEND_FAILED",
      message: extractPromptRejectionReason(raw),
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: "DAILY_SESSION_SEND_FAILED",
      message: sanitizeHostError(err, "消息送入超级肥鱼会话失败，请稍后重试"),
    };
  } finally {
    cleanup();
  }
}

async function handleSend(rctx: RouteContext, controller: SessionControllerPort | null, probe: HostProbe): Promise<void> {
  const body = await readBodyObject(rctx);
  if (!body) return;

  const rawRequestId = body.requestId;
  if (typeof rawRequestId !== "string" || !REQUEST_ID_RE.test(rawRequestId)) {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_REQUEST", message: "requestId 必填且须为合法短标识。" });
    return;
  }
  const requestId = rawRequestId;

  if (typeof body.text !== "string") {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_TEXT", message: "消息内容必须是非空文本。" });
    return;
  }
  const cleanText = body.text.trim();
  if (!cleanText || cleanText.length > MAX_TEXT_CHARS) {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_TEXT", message: "消息内容 trim 后须非空且不超过 20000 字。" });
    return;
  }

  const target = await resolveTargetForSessionId(rctx.deps.ctx, rctx.deps, controller, body.sessionId, probe);
  if (!target.ok) {
    if (target.probeFailed) {
      rctx.sendJson(503, false, null, {
        code: "DAILY_SESSION_PROBE_FAILED",
        message: "暂时无法核实该会话是否可用，请稍后重试。",
      });
    } else {
      rctx.sendJson(403, false, null, {
        code: "DAILY_SESSION_INVALID_TARGET",
        message: "目标会话不是当前可投递的超级肥鱼旗舰会话。",
      });
    }
    return;
  }

  const sendKey = `${target.row.hostSessionId}\n${cleanText}`;
  const map = mapsFor(rctx.deps).send;
  const existing = map.get(requestId);
  if (existing) {
    if (existing.sessionKey !== sendKey) {
      rctx.sendJson(409, false, null, { code: "DAILY_SESSION_REQUEST_CONFLICT", message: "相同 requestId 不能用于不同的消息或会话。" });
      return;
    }
    const outcome = await existing.promise;
    if (outcome.ok) {
      let data = outcome.data;
      // 首次回执若还是未确认，重放时按最新宿主事件重新核实（消费/完成/错误可升级）；
      // 已确认的终态不回退，允许确认后可重复读取。
      if (data.runStage === "unconfirmed") {
        try {
          const state = await inspectPromptRunState(rctx.deps.ctx, target.row.hostSessionId, requestId);
          if (state.runStage !== "unconfirmed") data = { ...data, ...state };
        } catch { /* keep original unconfirmed receipt */ }
      }
      rctx.sendJson(200, true, { ...data, deduplicated: true }, null);
    } else {
      rctx.sendJson(outcome.status, false, null, { code: outcome.code, message: outcome.message });
    }
    return;
  }

  const promise = runSendPrompt(rctx.deps.ctx, rctx.deps, controller, {
    sessionId: target.row.hostSessionId,
    text: cleanText,
    requestId,
  });
  const entry: IdempotencyEntry<SendData> = { sessionKey: sendKey, promise };
  touchBoundedMap(map, requestId, entry);

  const outcome = await promise;
  if (outcome.ok) {
    // 成功后保留在缓存中供后续同 requestId 直接命中（不重复 prompt）
    if (map.get(requestId) === entry) touchBoundedMap(map, requestId, entry);
    rctx.sendJson(200, true, { ...outcome.data, deduplicated: false }, null);
  } else {
    if (map.get(requestId) === entry) map.delete(requestId);
    rctx.sendJson(outcome.status, false, null, { code: outcome.code, message: outcome.message });
  }
}

function extractCreatedSessionId(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (!isRecord(raw)) return "";
  const direct = nonEmptyString(raw.sessionId) || nonEmptyString(raw.id);
  if (direct) return direct;
  if (isRecord(raw.session)) {
    return nonEmptyString(raw.session.id) || nonEmptyString(raw.session.sessionId);
  }
  return "";
}

interface DailyCreateLocation {
  readonly workspaceId: string | null;
  readonly cwd: string | null;
  readonly recordedCwd: string | null;
}

type DailyPresetResult =
  | { readonly ok: true; readonly presetId: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

const DAILY_PREFERRED_PRESETS = ["super-agent-pm", "preset-super-agent-pm", "standard"] as const;

function isRecordFsDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 最近一个旗舰 DSH 会话留下的工作目录（优先 controlDb，其次 engine 只读回退）。 */
function latestFlagshipCwd(deps: RouteContext["deps"], botId: string): string | null {
  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    try {
      const row = db
        .prepare(
          `SELECT cwd FROM sf_sessions
           WHERE bot_id = ? AND host = 'dsh' AND cwd IS NOT NULL AND length(trim(cwd)) > 0
           ORDER BY COALESCE(last_seen_at, opened_at) DESC, opened_at DESC LIMIT 1`,
        )
        .get(botId);
      const found = row && nonEmptyString(row.cwd);
      if (found) return found;
    } catch { /* fall through to engine */ }
  }
  const engine = deps.engine as unknown as { listSessionsByBot?: (id: string) => unknown };
  try {
    if (typeof engine?.listSessionsByBot === "function") {
      const res = engine.listSessionsByBot(botId) as { ok?: boolean; data?: unknown } | null;
      const list = Array.isArray(res) ? res : res && res.ok !== false && Array.isArray(res.data) ? res.data : [];
      for (const raw of list) {
        if (isRecord(raw) && nonEmptyString(raw.cwd)) return nonEmptyString(raw.cwd);
      }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 为新建旗舰会话解析宿主真实位置：优先复用最近旗舰会话的 cwd（已注册工作区 → workspaceId；
 * 否则存在的目录 → cwd），其次取工作区列表第一项的默认主目录；两者都无则交给宿主默认 cwd。
 * `workspaceId` 与 `cwd` 严格互斥（宿主 `SessionCreateRequest` 契约）。
 */
async function resolveDailyCreateLocation(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  botId: string,
): Promise<DailyCreateLocation> {
  const wsRegRaw = safeService(ctx, "workspaceRegistry");
  const wsReg = isRecord(wsRegRaw) ? wsRegRaw : null;
  let wsList: Record<string, unknown>[] = [];
  try {
    if (wsReg && typeof wsReg.list === "function") {
      const listed = await (wsReg.list as () => unknown).call(wsReg);
      if (Array.isArray(listed)) wsList = listed.filter(isRecord);
    }
  } catch { /* workspace listing optional */ }
  const mainDirOf = (ws: Record<string, unknown>): string | null => {
    try {
      const envId = nonEmptyString(ws.defaultEnvironmentId);
      const envs = wsReg && isRecord(wsReg.environments) ? wsReg.environments : null;
      if (envId && envs && typeof envs.mainDirectory === "function") {
        return nonEmptyString((envs.mainDirectory as (id: string) => unknown).call(envs, envId));
      }
    } catch { /* ignore */ }
    return null;
  };

  let candidateCwd = latestFlagshipCwd(deps, botId);
  if (!candidateCwd && wsList.length > 0) candidateCwd = mainDirOf(wsList[0]!);

  let workspaceId: string | null = null;
  let cwd: string | null = null;
  let recordedCwd: string | null = candidateCwd;
  if (candidateCwd) {
    let resolveThrew = false;
    if (wsReg && typeof wsReg.resolveByPath === "function") {
      try {
        const ws = await (wsReg.resolveByPath as (path: string) => unknown).call(wsReg, candidateCwd);
        if (isRecord(ws) && nonEmptyString(ws.id)) workspaceId = nonEmptyString(ws.id);
      } catch {
        resolveThrew = true;
      }
    }
    if (!workspaceId && !resolveThrew && isRecordFsDir(candidateCwd)) cwd = candidateCwd;
  }
  if (!workspaceId && !cwd && wsList.length > 0) {
    const ws = wsList[0]!;
    const id = nonEmptyString(ws.id);
    if (id) {
      workspaceId = id;
      recordedCwd = mainDirOf(ws) ?? recordedCwd;
    }
  }
  return { workspaceId, cwd, recordedCwd };
}

/**
 * 解析新建旗舰会话要传给宿主的 agentPreset：优先旗舰默认预设名，其次官方 standard；
 * 都不可用时退回宿主实际列出的第一个合法预设；宿主没注册任何预设时诚实失败（绝不带空预设硬建）。
 */
async function resolveDailyAgentPreset(ctx: HostContextLike, deps: RouteContext["deps"]): Promise<DailyPresetResult> {
  const dispatcher = dispatcherOf(deps);
  if (dispatcher && typeof dispatcher.validateGeneralAgentPreset === "function") {
    let available: string[] = [];
    for (const candidate of DAILY_PREFERRED_PRESETS) {
      try {
        const res = await dispatcher.validateGeneralAgentPreset(candidate);
        if (res && res.ok === true && nonEmptyString(res.presetId)) return { ok: true, presetId: res.presetId };
        if (res && res.ok === false && Array.isArray(res.availablePresets)) {
          available = res.availablePresets.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
        }
      } catch { /* try next candidate */ }
    }
    for (const fallback of available.slice(0, 3)) {
      if ((DAILY_PREFERRED_PRESETS as readonly string[]).includes(fallback)) continue;
      try {
        const res = await dispatcher.validateGeneralAgentPreset(fallback);
        if (res && res.ok === true && nonEmptyString(res.presetId)) return { ok: true, presetId: res.presetId };
      } catch { /* try next */ }
    }
    return { ok: false, code: "DAILY_SESSION_NO_AGENT_PRESET", message: "宿主没有可用的 Agent 预设，未创建会话。" };
  }

  const presetsRaw = safeService(ctx, "agentPresets");
  const presets = isRecord(presetsRaw) ? presetsRaw : null;
  if (presets) {
    try {
      const listedIds: string[] = [];
      if (typeof presets.list === "function") {
        const items = await (presets.list as () => unknown).call(presets);
        if (Array.isArray(items)) {
          for (const entry of items) {
            const id = typeof entry === "string"
              ? entry.trim()
              : isRecord(entry) ? nonEmptyString(entry.id) || nonEmptyString(entry.name) : "";
            if (id && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) listedIds.push(id);
          }
        }
      } else if (typeof presets.has === "function") {
        for (const candidate of DAILY_PREFERRED_PRESETS) {
          try {
            if (await (presets.has as (id: string) => unknown).call(presets, candidate)) listedIds.push(candidate);
          } catch { /* ignore */ }
        }
      }
      for (const candidate of DAILY_PREFERRED_PRESETS) {
        if (listedIds.includes(candidate)) return { ok: true, presetId: candidate };
      }
      const sorted = [...new Set(listedIds)].sort();
      if (sorted.length > 0) return { ok: true, presetId: sorted[0]! };
      if (typeof presets.list === "function" || typeof presets.has === "function") {
        // 宿主确实提供了预设服务但没有任何可用预设：诚实失败，不臆造。
        return { ok: false, code: "DAILY_SESSION_NO_AGENT_PRESET", message: "宿主没有可用的 Agent 预设，未创建会话。" };
      }
    } catch { /* fall through */ }
  }
  // 无预设服务可探测（精简测试/旧宿主）：DSH 0.4.1 内置 standard 预设。
  return { ok: true, presetId: "standard" };
}

/**
 * 可靠落账：优先 engine.upsertSession（正式事务路径，引擎失败即失败，不绕路写库）；
 * engine 不存在时才回退 direct controlDb（保留真实列，project/stream/parent 全空）。
 */
function persistOpenedSession(
  deps: RouteContext["deps"],
  botId: string,
  hostSessionId: string,
  recordedCwd: string | null,
): boolean {
  const engine = deps.engine as unknown as { upsertSession?: (input: Record<string, unknown>) => unknown };
  if (typeof engine?.upsertSession === "function") {
    try {
      const res = engine.upsertSession({
        host: "dsh",
        sessionId: hostSessionId,
        botId,
        projectId: null,
        streamId: null,
        sessionKey: DAILY_FLAGSHIP_SESSION_KEY,
        title: DAILY_SESSION_TITLE,
        status: "active",
        ...(recordedCwd ? { cwd: recordedCwd } : {}),
        skipAutoMatch: true,
      }) as { ok?: boolean } | null;
      return !!res && res.ok !== false;
    } catch {
      return false;
    }
  }

  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    try {
      const existing = db
        .prepare("SELECT session_uid FROM sf_sessions WHERE host = 'dsh' AND session_id = ? LIMIT 1")
        .get(hostSessionId);
      const sessionUid = existing && nonEmptyString(existing.session_uid)
        ? String(existing.session_uid)
        : nextId("session");
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO sf_sessions (
           session_uid, host, session_id, session_key, bot_id, project_id, stream_id, parent_session_uid, cwd, title, status,
           host_archived, host_blank, is_analyst, opened_at, last_seen_at, closed_at, close_reason
         ) VALUES (?, 'dsh', ?, ?, ?, NULL, NULL, NULL, ?, ?, 'active', 0, 0, 0, ?, ?, NULL, NULL)
         ON CONFLICT(host, session_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           session_key = excluded.session_key,
           project_id = NULL,
           stream_id = NULL,
           parent_session_uid = NULL,
           cwd = COALESCE(excluded.cwd, sf_sessions.cwd),
           title = excluded.title,
           status = 'active',
           host_archived = 0,
           host_blank = 0,
           last_seen_at = excluded.last_seen_at,
           closed_at = NULL,
           close_reason = NULL`,
      ).run(sessionUid, hostSessionId, DAILY_FLAGSHIP_SESSION_KEY, botId, recordedCwd, DAILY_SESSION_TITLE, now, now);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** 创建失败/身份重映射时把预落账行标成关闭墓碑（尽力而为，不掩盖主错误）。 */
function closeOpenedSessionRow(
  deps: RouteContext["deps"],
  botId: string,
  hostSessionId: string,
  reason: string,
): void {
  const engine = deps.engine as unknown as { upsertSession?: (input: Record<string, unknown>) => unknown };
  if (typeof engine?.upsertSession === "function") {
    try {
      engine.upsertSession({
        host: "dsh",
        sessionId: hostSessionId,
        botId,
        status: "closed",
        closeReason: reason,
        skipAutoMatch: true,
      });
      return;
    } catch { /* fall through */ }
  }
  const db = deps.controlDb as SqlDatabase | undefined;
  if (db && typeof db.prepare === "function") {
    try {
      db.prepare("UPDATE sf_sessions SET status = 'closed', close_reason = ?, closed_at = ? WHERE host = 'dsh' AND session_id = ?")
        .run(reason, new Date().toISOString(), hostSessionId);
    } catch { /* best effort */ }
  }
}

function buildOpenPayload(
  session: PublicDailySession,
  requestId: string,
  reused: boolean,
): Record<string, unknown> {
  return {
    session: { hostSessionId: session.hostSessionId, title: session.title, botId: session.botId },
    hostSessionId: session.hostSessionId,
    sessionId: session.hostSessionId,
    title: session.title,
    botId: session.botId,
    reused,
    created: !reused,
    requestId,
  };
}

interface OpenCore {
  readonly session: PublicDailySession;
  readonly reused: boolean;
  readonly created: boolean;
}

async function runOpen(
  ctx: HostContextLike,
  deps: RouteContext["deps"],
  controller: SessionControllerPort | null,
  probe: HostProbe,
): Promise<ActionOutcome<OpenCore>> {
  try {
    // 1. 显式调用先复查是否已有活跃旗舰普通会话：有则直接复用，绝不新建
    const found = await findBestActiveFlagshipSession(ctx, deps, controller, probe);
    if (found.session) {
      return { ok: true, data: { session: found.session, reused: true, created: false } };
    }
    if (found.probeFailed) {
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_PROBE_FAILED",
        message: "暂时无法核实已有旗舰会话，未创建新会话，请稍后重试。",
      };
    }

    // 2. 无可用会话时才显式创建；缺任一真实能力都诚实失败，不建半残会话
    const bot = findFlagshipBot(deps);
    if (!bot) {
      return { ok: false, status: 503, code: "DAILY_SESSION_OPEN_FAILED", message: "未找到处于启用状态的旗舰伙伴，未创建会话。" };
    }
    if (!controller || typeof controller.create !== "function") {
      return { ok: false, status: 503, code: "DAILY_SESSION_OPEN_FAILED", message: "宿主会话服务暂不可用，未创建会话。" };
    }
    if (typeof controller.prompt !== "function") {
      return { ok: false, status: 503, code: "DAILY_SESSION_OPEN_FAILED", message: "宿主会话服务暂不支持投递消息，未创建会话。" };
    }

    const preset = await resolveDailyAgentPreset(ctx, deps);
    if (!preset.ok) {
      return { ok: false, status: 503, code: preset.code, message: preset.message };
    }
    const location = await resolveDailyCreateLocation(ctx, deps, bot.botId);

    // 3. 先可靠落账（含真实旗舰归属/标题/cwd），失败绝不调用 create
    const preMintedId = `session-${randomUUID()}`;
    if (!persistOpenedSession(deps, bot.botId, preMintedId, location.recordedCwd)) {
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_PERSIST_FAILED",
        message: "会话登记未能可靠落账，未创建宿主会话。",
      };
    }
    if (!findOrdinarySessionByTargetId(deps, bot.botId, preMintedId)) {
      closeOpenedSessionRow(deps, bot.botId, preMintedId, "persist_unverified");
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_PERSIST_FAILED",
        message: "会话登记写入后仍无法按旗舰普通会话读回，未创建宿主会话。",
      };
    }

    // 4. 宿主真实创建契约：sessionId + agentPreset + (workspaceId XOR cwd)；title 只能走 rename
    const createReq: Record<string, unknown> = { sessionId: preMintedId, agentPreset: preset.presetId };
    if (location.workspaceId) createReq.workspaceId = location.workspaceId;
    else if (location.cwd) createReq.cwd = location.cwd;

    const { controller: ac, cleanup } = makeTimeoutSignal(SEND_TIMEOUT_MS);
    let createdRaw: unknown;
    try {
      createdRaw = await controller.create(createReq, ac.signal);
    } catch (err) {
      closeOpenedSessionRow(deps, bot.botId, preMintedId, "spawn_create_failed");
      return {
        ok: false,
        status: 502,
        code: "DAILY_SESSION_OPEN_FAILED",
        message: sanitizeHostError(err, "创建超级肥鱼会话失败，请稍后重试"),
      };
    } finally {
      cleanup();
    }

    const returnedId = extractCreatedSessionId(createdRaw);
    const hostSessionId = returnedId || preMintedId;
    if (returnedId && returnedId !== preMintedId) {
      // 宿主可能返回不同的真实 sessionId：旧预落账行标墓碑，再为真实 id 落账；落账失败绝不报成功。
      closeOpenedSessionRow(deps, bot.botId, preMintedId, "spawn_id_remapped");
      const persisted = persistOpenedSession(deps, bot.botId, returnedId, location.recordedCwd);
      if (!persisted || !findOrdinarySessionByTargetId(deps, bot.botId, returnedId)) {
        return {
          ok: false,
          status: 503,
          code: "DAILY_SESSION_PERSIST_FAILED",
          message: "宿主会话已创建，但会话登记未能可靠落账，未返回成功。",
        };
      }
    } else if (!returnedId) {
      // 宿主未返回身份：只有宿主列表/状态能核实预铸 id 真实存在时才继续。
      const exists = await verifyHostSessionUsable(ctx, controller, preMintedId, {});
      if (!exists.ok) {
        closeOpenedSessionRow(deps, bot.botId, preMintedId, "spawn_create_unconfirmed");
        return {
          ok: false,
          status: 502,
          code: "DAILY_SESSION_OPEN_FAILED",
          message: "宿主未返回会话身份且无法核实创建成功，未返回成功。",
        };
      }
    }

    if (typeof controller.rename === "function") {
      try {
        await controller.rename({ sessionId: hostSessionId, title: DAILY_SESSION_TITLE });
      } catch { /* 标题投影失败不影响会话身份与可读性，落账/发现都不依赖标题 */ }
    }

    // 5. 返回成功前核实：落账行仍符合身份契约 + 宿主可用 + 历史可读
    const row = findOrdinarySessionByTargetId(deps, bot.botId, hostSessionId);
    if (!row) {
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_OPEN_UNVERIFIED",
        message: "宿主会话已创建，但会话登记无法按旗舰普通会话读回，未返回成功。",
      };
    }
    const usable = await verifyHostSessionUsable(ctx, controller, hostSessionId, {});
    if (!usable.ok) {
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_OPEN_UNVERIFIED",
        message: "宿主会话已创建，但尚无法核实其可用性，未返回成功，请稍后刷新重试。",
      };
    }
    const readable = await readSessionEvents(ctx, hostSessionId);
    if (!readable.readOk) {
      return {
        ok: false,
        status: 503,
        code: "DAILY_SESSION_OPEN_UNVERIFIED",
        message: "宿主会话已创建，但暂时无法读取其记录，未返回成功，请稍后刷新重试。",
      };
    }

    return {
      ok: true,
      data: {
        session: {
          hostSessionId,
          title: row.title.trim() || DAILY_SESSION_TITLE,
          botId: bot.botId,
        },
        reused: false,
        created: true,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 500,
      code: "DAILY_SESSION_OPEN_FAILED",
      message: sanitizeHostError(err, "创建超级肥鱼会话失败，请稍后重试"),
    };
  }
}

async function handleOpen(rctx: RouteContext, controller: SessionControllerPort | null, probe: HostProbe): Promise<void> {
  const body = await readBodyObject(rctx);
  if (!body) return;
  const rawRequestId = body.requestId;
  if (typeof rawRequestId !== "string" || !REQUEST_ID_RE.test(rawRequestId)) {
    rctx.sendJson(400, false, null, { code: "DAILY_SESSION_INVALID_REQUEST", message: "requestId 必填且须为合法短标识。" });
    return;
  }
  const requestId = rawRequestId;

  const maps = mapsFor(rctx.deps);
  const map = maps.open;
  const existing = map.get(requestId);
  if (existing) {
    const outcome = await existing.promise;
    if (outcome.ok) {
      rctx.sendJson(200, true, { ...outcome.data, deduplicated: true }, null);
    } else {
      rctx.sendJson(outcome.status, false, null, { code: outcome.code, message: outcome.message });
    }
    return;
  }

  // 不同 requestId 的并发 /open 共用同一飞行中的“发现+创建”；每个调用方拿自己的 requestId 回执。
  let shared = maps.openInFlight ?? null;
  if (!shared) {
    shared = runOpen(rctx.deps.ctx, rctx.deps, controller, probe).catch((err): ActionOutcome<OpenCore> => ({
      ok: false,
      status: 500,
      code: "DAILY_SESSION_OPEN_FAILED",
      message: sanitizeHostError(err, "创建超级肥鱼会话失败，请稍后重试"),
    }));
    const settled = shared;
    maps.openInFlight = settled;
    void settled.then(
      () => { if (maps.openInFlight === settled) maps.openInFlight = null; },
      () => { if (maps.openInFlight === settled) maps.openInFlight = null; },
    );
  }
  const flight = shared;
  const promise: Promise<ActionOutcome<Record<string, unknown>>> = flight.then((outcome) => {
    if (!outcome.ok) return outcome;
    return { ok: true as const, data: buildOpenPayload(outcome.data.session, requestId, outcome.data.reused) };
  });
  const entry: IdempotencyEntry<Record<string, unknown>> = { sessionKey: "", promise };
  touchBoundedMap(map, requestId, entry);

  const outcome = await promise;
  if (outcome.ok) {
    if (map.get(requestId) === entry) touchBoundedMap(map, requestId, entry);
    rctx.sendJson(200, true, { ...outcome.data, deduplicated: false }, null);
  } else {
    if (map.get(requestId) === entry) map.delete(requestId);
    rctx.sendJson(outcome.status, false, null, { code: outcome.code, message: outcome.message });
  }
}

/**
 * 日常总控直连旗舰会话路由入口。紧邻 `tryHandleHomeRoutes` 之前挂载在 `DOMAIN_ROUTES`。
 */
export async function tryHandleSelfDailySessionRoutes(rctx: RouteContext): Promise<boolean> {
  const subpath = rctx.subpath;
  const known =
    subpath === BASE_SUBPATH
    || subpath === `${BASE_SUBPATH}/messages`
    || subpath === `${BASE_SUBPATH}/send`
    || subpath === `${BASE_SUBPATH}/open`;
  if (!known) return false;

  // 第二关之前的第一关：四个端点统一先做 owner 门禁，绝不泄露会话是否存在。
  if (!rctx.requireOwner()) return true;

  const expectedMethod = subpath === `${BASE_SUBPATH}/send` || subpath === `${BASE_SUBPATH}/open` ? "POST" : "GET";
  if (rctx.method !== expectedMethod) {
    rctx.sendJson(405, false, null, { code: "METHOD_NOT_ALLOWED", message: `该端点仅支持 ${expectedMethod}。` });
    return true;
  }

  const controller = safeService<SessionControllerPort>(rctx.deps.ctx, "sessionController");
  const probe: HostProbe = {};

  try {
    if (subpath === BASE_SUBPATH) {
      await handleGetSession(rctx, controller, probe);
    } else if (subpath === `${BASE_SUBPATH}/messages`) {
      await handleGetMessages(rctx, controller, probe);
    } else if (subpath === `${BASE_SUBPATH}/send`) {
      await handleSend(rctx, controller, probe);
    } else {
      await handleOpen(rctx, controller, probe);
    }
  } catch (err) {
    if (!rctx.res || !(rctx.res as { destroyed?: boolean }).destroyed) {
      rctx.sendJson(500, false, null, {
        code: "DAILY_SESSION_INTERNAL",
        message: sanitizeHostError(err, "日常会话服务暂时无法完成该操作"),
      });
    }
  }
  return true;
}
