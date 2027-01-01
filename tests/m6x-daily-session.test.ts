/**
 * m6x-daily-session — 日常总控直连旗舰「超级肥鱼」宿主会话的后端受控 HTTP 桥测试。
 *
 * 全部使用内存对象：内存 `node:sqlite`（按真实迁移列建表）+ 假 rctx / 假 sessionController /
 * 假事件存储 / 假 engine，绝不连接真实宿主、真实生产库或投递真实会话消息。
 * 同时通过真实 `createPanelRequestHandler` 验证 `DOMAIN_ROUTES` 挂载位置与浏览器 URL 前缀。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { tryHandleSelfDailySessionRoutes } from "../src/host/routes/self-daily-session-routes.ts";
import type { PanelRouteDeps, RouteContext } from "../src/host/route-helpers.ts";

const OWNER_PEER: WebServerPeerLike = { id: "peer-owner", principal: { kind: "owner" } };
const NON_OWNER_PEER: WebServerPeerLike = { id: "peer-member", principal: { kind: "member", id: "m-1" } };

interface SentReply {
  status: number;
  ok: boolean;
  data: any;
  error: { code: string; message: string } | null;
}

interface SessionSeed {
  uid: string;
  hostId: string;
  botId: string;
  host?: string;
  status?: string;
  title?: string | null;
  projectId?: string | null;
  sessionKey?: string | null;
  parentUid?: string | null;
  isAnalyst?: number;
  hostArchived?: number;
  hostBlank?: number;
  closedAt?: string | null;
  openedAt?: string;
  lastSeenAt?: string;
  onHost?: boolean;
  hostItemExtra?: Record<string, unknown>;
}

interface HarnessOptions {
  noFlagshipBot?: boolean;
  flagshipBotStatus?: string;
  omitSessionController?: boolean;
  omitPrompt?: boolean;
  omitList?: boolean;
  omitState?: boolean;
  omitPersistence?: boolean;
  persistenceOpenThrows?: boolean;
  omitSessionQuery?: boolean;
  omitControlDb?: boolean;
  omitEngineUpsert?: boolean;
  promptImpl?: (req: any, signal?: AbortSignal) => Promise<unknown> | unknown;
  createImpl?: (req: any) => Promise<unknown> | unknown;
  directPropsOnlyCtx?: boolean;
}

interface Harness {
  sqlite: DatabaseSync;
  trace: string[];
  hostItems: Array<Record<string, unknown>>;
  archivedIds: string[];
  events: Map<string, Array<Record<string, unknown>>>;
  sessionController: Record<string, any> | null;
  deps: PanelRouteDeps;
  addSession(seed: Partial<SessionSeed> & { uid: string; hostId: string }): void;
  addMembership(sessionUid: string, role?: string, status?: string): void;
  invoke(
    subpath: string,
    opts?: { method?: string; query?: Record<string, string | number>; body?: unknown; isOwner?: boolean },
  ): Promise<{ handled: boolean; reply: SentReply | null; trace: string[] }>;
  invokePanel(
    method: string,
    fullUrl: string,
    opts?: { peer?: WebServerPeerLike; body?: unknown },
  ): Promise<{ status: number; body: any; text: string }>;
  close(): void;
  lastHandles: any[];
  readSpyRecords: Array<{ hostSessionId: string; args: unknown[] }>;
  observeCalls: Array<{ hostSessionId: string; opts?: Record<string, unknown> }>;
  getDisposeCount(): number;
}

const openSqliteDbs: DatabaseSync[] = [];
afterEach(() => {
  while (openSqliteDbs.length > 0) {
    const db = openSqliteDbs.pop()!;
    try { db.close(); } catch { /* already closed */ }
  }
});

function createHarness(options: HarnessOptions = {}): Harness {
  const sqlite = new DatabaseSync(":memory:");
  openSqliteDbs.push(sqlite);
  sqlite.exec(`
    CREATE TABLE sf_bots (
      bot_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role_key TEXT,
      scope_kind TEXT NOT NULL DEFAULT 'org',
      scope_id TEXT NOT NULL DEFAULT 'org:default',
      model_policy_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active',
      is_flagship INTEGER NOT NULL DEFAULT 0,
      active_version INTEGER NOT NULL DEFAULT 1,
      avoid_frozen INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'agent',
      created_at TEXT NOT NULL
    );
    CREATE TABLE sf_sessions (
      session_uid TEXT PRIMARY KEY,
      host TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_key TEXT,
      bot_id TEXT NOT NULL,
      project_id TEXT,
      stream_id TEXT,
      parent_session_uid TEXT,
      worktree_id TEXT,
      cwd TEXT,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'opening',
      timeline_summary_json TEXT NOT NULL DEFAULT '{}',
      opened_at TEXT NOT NULL,
      last_seen_at TEXT,
      closed_at TEXT,
      close_reason TEXT,
      is_analyst INTEGER NOT NULL DEFAULT 0,
      host_archived INTEGER NOT NULL DEFAULT 0,
      host_blank INTEGER NOT NULL DEFAULT 0,
      UNIQUE (host, session_id)
    );
    CREATE TABLE sf_project_memberships (
      membership_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      stream_id TEXT,
      bot_id TEXT NOT NULL,
      role TEXT NOT NULL,
      session_uid TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const trace: string[] = [];
  let clockMs = Date.parse("2026-12-31T08:00:00.000Z");
  const nextIso = () => {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  };

  sqlite.prepare(
    `INSERT INTO sf_bots (bot_id, name, status, is_flagship, kind, created_at)
     VALUES (?, ?, ?, ?, 'agent', ?)`,
  ).run(
    "bot-flag",
    "超级肥鱼",
    options.flagshipBotStatus ?? "active",
    options.noFlagshipBot ? 0 : 1,
    nextIso(),
  );
  sqlite.prepare(
    `INSERT INTO sf_bots (bot_id, name, status, is_flagship, kind, created_at)
     VALUES ('bot-other', '其他伙伴', 'active', 0, 'agent', ?)`,
  ).run(nextIso());

  const hostItems: Array<Record<string, unknown>> = [];
  const archivedIds: string[] = [];
  const events = new Map<string, Array<Record<string, unknown>>>();
  let seqSeed = 1;

  function addSession(seed: Partial<SessionSeed> & { uid: string; hostId: string }): void {
    const openedAt = seed.openedAt ?? nextIso();
    const lastSeenAt = seed.lastSeenAt ?? openedAt;
    const status = seed.status ?? "active";
    sqlite.prepare(
      `INSERT INTO sf_sessions (
         session_uid, host, session_id, session_key, bot_id, project_id, parent_session_uid, title, status,
         opened_at, last_seen_at, closed_at, is_analyst, host_archived, host_blank
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      seed.uid,
      seed.host ?? "dsh",
      seed.hostId,
      seed.sessionKey ?? null,
      seed.botId,
      seed.projectId ?? null,
      seed.parentUid ?? null,
      seed.title === undefined ? "超级肥鱼 · 日常" : seed.title,
      status,
      openedAt,
      lastSeenAt,
      seed.closedAt ?? (status === "closed" ? lastSeenAt : null),
      seed.isAnalyst ?? 0,
      seed.hostArchived ?? 0,
      seed.hostBlank ?? 0,
    );
    if (seed.onHost !== false) {
      hostItems.push({
        sessionId: seed.hostId,
        updatedAt: Date.parse(lastSeenAt),
        running: status === "active",
        blank: false,
        ...(seed.hostItemExtra ?? {}),
      });
    }
    if (!events.has(seed.hostId)) events.set(seed.hostId, []);
  }

  function addMembership(sessionUid: string, role = "pm", status = "active"): void {
    sqlite.prepare(
      `INSERT INTO sf_project_memberships (
         membership_id, project_id, stream_id, bot_id, role, session_uid, status, created_at, updated_at
       ) VALUES (?, 'proj-1', ?, 'bot-flag', ?, ?, ?, ?, ?)`,
    ).run(
      `mem-${seqSeed++}`,
      role === "leader" ? "stream-1" : null,
      role,
      sessionUid,
      status,
      nextIso(),
      nextIso(),
    );
  }

  const sessionController: Record<string, any> | null = options.omitSessionController
    ? null
    : {
        ...(options.omitList ? {} : {
          list: vi.fn(async (_req?: unknown, _signal?: AbortSignal) => {
            trace.push("controller.list");
            return { items: hostItems.map((it) => ({ ...it })) };
          }),
        }),
        ...(options.omitState ? {} : {
          state: vi.fn(async (req: { sessionId: string }, _signal?: AbortSignal) => {
            trace.push("controller.state");
            const found = hostItems.some((it) => it.sessionId === req.sessionId);
            if (!found) throw new Error(`session/not-found: ${req.sessionId}`);
            return { cursor: 0, active: true, running: false, queue: [], pendingInput: [] };
          }),
        }),
        ...(options.omitPrompt ? {} : {
          prompt: vi.fn(async (req: any, signal?: AbortSignal) => {
            trace.push("controller.prompt");
            if (options.promptImpl) return options.promptImpl(req, signal);
            return { accepted: true };
          }),
        }),
        create: vi.fn(async (req: any) => {
          trace.push("controller.create");
          const createdRaw = options.createImpl
            ? await options.createImpl(req)
            : { sessionId: typeof req?.sessionId === "string" && req.sessionId ? req.sessionId : `created-host-${Date.now()}-${seqSeed++}`, agentPreset: "standard" };
          const rawSid = typeof createdRaw === "string"
            ? createdRaw.trim()
            : createdRaw && typeof createdRaw === "object"
              ? String(
                (createdRaw as any).sessionId
                ?? (createdRaw as any).id
                ?? (createdRaw as any).session?.sessionId
                ?? (createdRaw as any).session?.id
                ?? "",
              ).trim()
              : "";
          const sid = rawSid || (typeof req?.sessionId === "string" ? req.sessionId : "");
          if (sid && !hostItems.some((it) => it.sessionId === sid)) {
            hostItems.push({ sessionId: sid, updatedAt: Date.now(), running: false, blank: true });
          }
          if (sid && !events.has(sid)) events.set(sid, []);
          return createdRaw ?? { sessionId: sid, agentPreset: "standard" };
        }),
        rename: vi.fn(async (req: { sessionId: string; title: string }) => {
          trace.push("controller.rename");
          return { title: req.title, seq: 1 };
        }),
      };

  const readSpyRecords: Array<{ hostSessionId: string; args: unknown[] }> = [];
  const lastHandles: any[] = [];
  const sessionPersistence = options.omitPersistence
    ? null
    : {
        open: vi.fn(async (hostSessionId: string, mode?: string) => {
          trace.push("persistence.open");
          if (options.persistenceOpenThrows) throw new Error("open unavailable");
          if (!hostItems.some((it) => it.sessionId === hostSessionId)) return null;
          const log = events.get(hostSessionId) ?? [];
          const handle = {
            persistedEventCount: log.length,
            header: { id: hostSessionId },
            closed: false,
            read: vi.fn(async (...args: unknown[]) => {
              readSpyRecords.push({ hostSessionId, args });
              const offset = typeof args[0] === "number" ? args[0] : 0;
              const length = typeof args[1] === "number" ? args[1] : log.length;
              return { eventState: "ok", events: log.slice(offset, offset + length) };
            }),
            close: vi.fn(async () => { handle.closed = true; }),
          };
          (handle as any).mode = mode;
          lastHandles.push(handle);
          return handle;
        }),
      };



  let disposeCount = 0;
  const sessionQuery = options.omitSessionQuery
    ? null
    : {
        observeSession: vi.fn(async (hostSessionId: string, opts?: Record<string, unknown>) => {
          trace.push("sessionQuery.observeSession");
          observeCalls.push({ hostSessionId, opts });
          if (options.omitPersistence !== true && options.persistenceOpenThrows !== true) {
            // Still available as fallback, only consulted by route when needed.
          }
          const log = (events.get(hostSessionId) ?? []).slice();
          const cursor = log.length > 0 ? Math.max(...log.map((e) => Number(e.seq) || 0)) : -1;
          return {
            cursor,
            events: log,
            data: {
              seq: cursor + 1,
              readEvents: async (fromSeq?: number, toSeqExclusive?: number) => {
                const start = typeof fromSeq === "number" ? fromSeq : 0;
                const end = typeof toSeqExclusive === "number" ? toSeqExclusive : log.length;
                return log.filter((e) => Number(e.seq) >= start && Number(e.seq) < end);
              },
            },
            [Symbol.dispose]: () => { disposeCount += 1; },
          };
        }),
      };
  const observeCalls: Array<{ hostSessionId: string; opts?: Record<string, unknown> }> = [];



  const engine: Record<string, any> = {
    upsertSession: options.omitEngineUpsert ? undefined : vi.fn((input: any) => {
      trace.push("engine.upsertSession");
      const now = nextIso();
      sqlite.prepare(
        `INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, title, status, opened_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host, session_id) DO UPDATE SET
           bot_id = excluded.bot_id,
           title = COALESCE(excluded.title, sf_sessions.title),
           status = excluded.status,
           last_seen_at = excluded.last_seen_at,
           closed_at = NULL,
           close_reason = NULL`,
      ).run(
        `ses_test_${input.sessionId}`,
        input.host ?? "dsh",
        input.sessionId,
        input.botId ?? "bot-flag",
        input.title ?? null,
        input.status ?? "active",
        now,
        now,
      );
      const row = sqlite.prepare("SELECT * FROM sf_sessions WHERE host = ? AND session_id = ?")
        .get(input.host ?? "dsh", input.sessionId) as Record<string, unknown>;
      return { ok: true, data: mapRowToView(row), effects: [] };
    }),
    listBots: vi.fn(() => {
      const rows = sqlite.prepare("SELECT * FROM sf_bots ORDER BY created_at ASC").all() as Array<Record<string, unknown>>;
      return {
        ok: true,
        data: rows.map((r) => ({
          botId: String(r.bot_id),
          name: String(r.name),
          status: String(r.status),
          isFlagship: Number(r.is_flagship) === 1,
          kind: String(r.kind ?? "agent"),
        })),
      };
    }),
    listSessionsByBot: vi.fn((botId: string) => {
      const rows = sqlite.prepare(
        "SELECT * FROM sf_sessions WHERE bot_id = ? AND host <> 'subagent' AND COALESCE(host_archived, 0) = 0 ORDER BY COALESCE(last_seen_at, opened_at) DESC",
      ).all(botId) as Array<Record<string, unknown>>;
      return { ok: true, data: rows.map(mapRowToView) };
    }),
    getSessionByHostId: vi.fn((host: string, hostSessionId: string) => {
      const row = sqlite.prepare("SELECT * FROM sf_sessions WHERE host = ? AND session_id = ?").get(host, hostSessionId) as Record<string, unknown> | undefined;
      return { ok: true, data: row ? mapRowToView(row) : null };
    }),
    getHealth: vi.fn(() => ({ ok: true, data: { ok: true }, effects: [] })),
  };

  function mapRowToView(r: Record<string, unknown>): Record<string, unknown> {
    return {
      sessionUid: String(r.session_uid),
      host: String(r.host),
      sessionId: String(r.session_id),
      botId: String(r.bot_id),
      botName: "超级肥鱼",
      projectId: r.project_id ?? null,
      projectKey: null,
      streamId: r.stream_id ?? null,
      parentSessionUid: r.parent_session_uid ?? null,
      cwd: null,
      title: r.title ?? null,
      status: String(r.status),
      timelineSummary: null,
      openedAt: String(r.opened_at),
      lastSeenAt: r.last_seen_at ?? null,
      closedAt: r.closed_at ?? null,
      hostArchived: Number(r.host_archived ?? 0) === 1,
      hostBlank: Number(r.host_blank ?? 0) === 1,
    };
  }

  const controlDb = options.omitControlDb
    ? undefined
    : {
        prepare(sql: string) {
          trace.push("db.prepare");
          return sqlite.prepare(sql);
        },
        exec(sql: string) { return sqlite.exec(sql); },
        close() { /* closed by test teardown */ },
      };

  const workspaceRegistry = { archivedSessionIds: archivedIds };
  const ctx: Record<string, unknown> = options.directPropsOnlyCtx
    ? { sessionController, sessionPersistence, sessionQuery, workspaceRegistry }
    : {
        get(name: string) {
          const map: Record<string, unknown> = {
            sessionController,
            sessionPersistence,
            sessionQuery,
            workspaceRegistry,
          };
          return map[name];
        },
      };

  const deps = {
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine,
    ctx,
    outbox: {} as never,
    ...(controlDb ? { controlDb: controlDb as never } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as unknown as PanelRouteDeps;

  async function invoke(
    subpath: string,
    opts: { method?: string; query?: Record<string, string | number>; body?: unknown; isOwner?: boolean } = {},
  ): Promise<{ handled: boolean; reply: SentReply | null; trace: string[] }> {
    const method = opts.method ?? "GET";
    const isOwner = opts.isOwner !== false;
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) sp.set(k, String(v));
    const traceBefore = trace.length;
    let reply: SentReply | null = null;
    const rctx: Record<string, unknown> = {
      method,
      subpath,
      seg: subpath.split("/").filter(Boolean),
      sp,
      isOwner,
      deps,
      engine: deps.engine,
      req: { method, url: `${deps.prefix}${subpath}`, body: opts.body },
      res: { destroyed: false },
      requireOwner: () => {
        trace.push("requireOwner");
        if (!isOwner) {
          reply = { status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅 owner 可操作" } };
          return false;
        }
        return true;
      },
      sendJson: (statusCode: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
        reply = { status: statusCode, ok, data, error };
      },
      readJsonBodyOrReply: async () => {
        const b = opts.body === undefined ? {} : opts.body;
        if (b === null || typeof b !== "object" || Array.isArray(b)) {
          reply = { status: 400, ok: false, data: null, error: { code: "INVALID_JSON", message: "bad json" } };
          return null;
        }
        return { body: b as Record<string, unknown>, rawText: JSON.stringify(b) };
      },
    };
    const handled = await tryHandleSelfDailySessionRoutes(rctx as unknown as RouteContext);
    return { handled, reply, trace: trace.slice(traceBefore) };
  }

  const panelHandler: PanelRequestHandler = createPanelRequestHandler(deps);

  async function invokePanel(
    method: string,
    fullUrl: string,
    opts: { peer?: WebServerPeerLike; body?: unknown } = {},
  ): Promise<{ status: number; body: any; text: string }> {
    const peer = "peer" in opts ? opts.peer : OWNER_PEER;
    const result = { status: 0, body: null as any, text: "" };
    const req: Record<string, unknown> = { method, url: fullUrl, headers: {} };
    if (opts.body !== undefined) req.body = opts.body;
    const res: Record<string, unknown> = {
      destroyed: false,
      writeHead(status: number) { result.status = status; return res; },
      setHeader() { return res; },
      end(payload?: unknown) {
        result.text = typeof payload === "string" ? payload : String(payload ?? "");
        try { result.body = JSON.parse(result.text); } catch { result.body = null; }
        return res;
      },
      on() { return res; },
      once() { return res; },
      off() { return res; },
    };
    await panelHandler(req as never, res as never, peer);
    return result;
  }

  return {
    sqlite,
    trace,
    hostItems,
    archivedIds,
    events,
    sessionController,
    deps,
    addSession,
    addMembership,
    invoke,
    invokePanel,
    lastHandles,
    readSpyRecords,
    observeCalls,
    getDisposeCount: () => disposeCount,
    close() {
      try { sqlite.close(); } catch { /* noop */ }
      const idx = openSqliteDbs.indexOf(sqlite);
      if (idx >= 0) openSqliteDbs.splice(idx, 1);
    },
  };
}



function getLastHandles(h: Harness): any[] {
  return h.lastHandles;
}

function seedStandardFlagship(h: Harness): void {
  h.addSession({
    uid: "ses_flag_1",
    hostId: "hs-flag-1",
    botId: "bot-flag",
    status: "active",
    title: "超级肥鱼 · 日常",
    lastSeenAt: "2026-12-31T09:00:00.000Z",
    openedAt: "2026-12-31T08:00:00.000Z",
  });
}

describe("挂载与路径边界（panel-routes DOMAIN_ROUTES + URL 前缀）", () => {
  it("非目标 subpath 一律返回 false 且不触发 owner 门禁或副作用", async () => {
    const h = createHarness();
    for (const sp of ["/home/chat", "/home/overview", "/home/daily-sessionx", "/home/daily-session/messages/extra", "/companion"]) {
      const r = await h.invoke(sp, { method: "POST", body: { text: "hi", sessionId: "hs-flag-1", requestId: "r-x" } });
      expect(r.handled).toBe(false);
      expect(r.trace).toEqual([]);
      expect(r.reply).toBeNull();
    }
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });

  it("通过真实 createPanelRequestHandler 在 /superfish/api 前缀下可达全部四个端点", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const base = `${DEFAULT_PANEL_API_PREFIX}/home/daily-session`;

    const s = await h.invokePanel("GET", base);
    expect(s.status).toBe(200);
    expect(s.body.ok).toBe(true);
    expect(s.body.data).toEqual({
      session: { hostSessionId: "hs-flag-1", title: "超级肥鱼 · 日常", botId: "bot-flag" },
    });

    h.events.set("hs-flag-1", [
      { type: "user/message", seq: 0, time: 1000, data: { id: "u0", role: "user", content: [{ type: "text", text: "在吗" }], source: { kind: "user" } } },
    ]);
    const m = await h.invokePanel("GET", `${base}/messages?sessionId=hs-flag-1`);
    expect(m.status).toBe(200);
    expect(m.body.ok).toBe(true);
    expect(m.body.data.sessionId).toBe("hs-flag-1");
    expect(m.body.data.messages).toHaveLength(1);
    expect(m.body.data.messages[0].text).toBe("在吗");

    const send = await h.invokePanel("POST", `${base}/send`, {
      body: { sessionId: "hs-flag-1", text: "帮我看下今天安排", requestId: "req-panel-send-1" },
    });
    expect(send.status).toBe(200);
    expect(send.body.ok).toBe(true);
    expect(send.body.data).toMatchObject({
      admitted: true,
      sessionId: "hs-flag-1",
      requestId: "req-panel-send-1",
      message: "已送入超级肥鱼会话",
    });

    const open = await h.invokePanel("POST", `${base}/open`, { body: { requestId: "req-panel-open-1" } });
    expect(open.status).toBe(200);
    expect(open.body.ok).toBe(true);
    expect(h.sessionController?.create).not.toHaveBeenCalled();

    // 不吞掉其它路由：未知相邻路径仍按面板默认 404，其它方法落到 owner/method 边界
    const other = await h.invokePanel("GET", `${DEFAULT_PANEL_API_PREFIX}/home/daily-sessionx`);
    expect(other.status).toBe(404);
  });

  it("真实面板链路下非 owner peer 与无 peer 四端点全部 403 且绝不触碰存储/宿主服务", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const base = `${DEFAULT_PANEL_API_PREFIX}/home/daily-session`;
    const urls: Array<[string, string, unknown?]> = [
      ["GET", base],
      ["GET", `${base}/messages?sessionId=hs-flag-1`],
      ["POST", `${base}/send`, { sessionId: "hs-flag-1", text: "hi", requestId: "np-1" }],
      ["POST", `${base}/open`, { requestId: "np-2" }],
    ];
    for (const [method, url, body] of urls) {
      const r1 = await h.invokePanel(method, url, { peer: NON_OWNER_PEER, body });
      expect(r1.status).toBe(403);
      expect(r1.body.ok).toBe(false);
      expect(r1.body.data).toBeNull();
      expect(JSON.stringify(r1.body)).not.toContain("hs-flag-1");
      const r2 = await h.invokePanel(method, url, { peer: undefined, body });
      expect(r2.status).toBe(403);
    }
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });
});

describe("owner 门禁是第一关（四个端点、内存假 rctx）", () => {
  it("非 owner 四端点全拒，requireOwner 之前零 DB 查询、零宿主调用、零会话存在性泄露", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const cases: Array<[string, string, unknown?]> = [
      ["/home/daily-session", "GET"],
      ["/home/daily-session/messages", "GET", undefined],
      ["/home/daily-session/send", "POST", { sessionId: "hs-flag-1", text: "hello", requestId: "nonowner-r1" }],
      ["/home/daily-session/open", "POST", { requestId: "nonowner-r2" }],
    ];
    for (const [subpath, method, body] of cases) {
      const r = await h.invoke(subpath, { method, body, isOwner: false, query: { sessionId: "hs-flag-1" } });
      expect(r.handled).toBe(true);
      expect(r.reply?.status).toBe(403);
      expect(r.reply?.ok).toBe(false);
      expect(r.reply?.data).toBeNull();
      expect(r.trace).toEqual(["requireOwner"]);
    }
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });

  it("owner 门禁优先于 HTTP method 校验（非 owner 用错方法也只得到统一 403）", async () => {
    const h = createHarness();
    const r = await h.invoke("/home/daily-session/send", { method: "GET", isOwner: false });
    expect(r.reply?.status).toBe(403);
    expect(r.trace).toEqual(["requireOwner"]);
  });

  it("owner 使用错误方法访问匹配端点返回 405 且不执行写入", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const r = await h.invoke("/home/daily-session", { method: "POST", body: {} });
    expect(r.handled).toBe(true);
    expect(r.reply?.status).toBe(405);
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });
});

describe("GET /home/daily-session：旗舰定位、普通会话筛选与宿主存在性核实", () => {
  it("挑选旗舰 BOT 本宿主普通根会话（active|idle，按最近活跃），排除他 BOT/关闭/归档/子代理/房间/岗位/分析；标题不参与筛选", async () => {
    const h = createHarness();
    // 先放入各种更「新」但非法的干扰项
    h.addSession({ uid: "s_other", hostId: "hs-other", botId: "bot-other", lastSeenAt: "2026-12-31T12:00:00.000Z" });
    h.addSession({ uid: "s_closed", hostId: "hs-closed", botId: "bot-flag", status: "closed", closedAt: "2026-12-31T12:01:00.000Z", lastSeenAt: "2026-12-31T12:01:00.000Z" });
    h.addSession({ uid: "s_lost", hostId: "hs-lost", botId: "bot-flag", status: "lost", lastSeenAt: "2026-12-31T12:02:00.000Z" });
    h.addSession({ uid: "s_opening", hostId: "hs-opening", botId: "bot-flag", status: "opening", lastSeenAt: "2026-12-31T12:03:00.000Z" });
    h.addSession({ uid: "s_arch_db", hostId: "hs-arch-db", botId: "bot-flag", hostArchived: 1, lastSeenAt: "2026-12-31T12:04:00.000Z" });
    h.addSession({ uid: "s_arch_host", hostId: "hs-arch-host", botId: "bot-flag", lastSeenAt: "2026-12-31T12:05:00.000Z" });
    h.archivedIds.push("hs-arch-host");
    h.addSession({ uid: "s_sub_host_col", hostId: "hs-sub-col", botId: "bot-flag", host: "subagent", lastSeenAt: "2026-12-31T12:06:00.000Z" });
    h.addSession({ uid: "s_child", hostId: "hs-child", botId: "bot-flag", parentUid: "s_valid_1", lastSeenAt: "2026-12-31T12:07:00.000Z" });
    h.addSession({ uid: "s_room_key", hostId: "hs-room", botId: "bot-flag", sessionKey: "room:room-1", lastSeenAt: "2026-12-31T12:08:00.000Z" });
    h.addSession({ uid: "s_steering_key", hostId: "hs-steer", botId: "bot-flag", sessionKey: "steering:proj-1", lastSeenAt: "2026-12-31T12:09:00.000Z" });
    h.addSession({ uid: "s_role_pm", hostId: "hs-role-pm", botId: "bot-flag", lastSeenAt: "2026-12-31T12:10:00.000Z" });
    h.addMembership("s_role_pm", "pm", "active");
    h.addSession({ uid: "s_analyst", hostId: "hs-analyst", botId: "bot-flag", isAnalyst: 1, lastSeenAt: "2026-12-31T12:11:00.000Z" });
    // 宿主列表里伪装子代理（origin=subagent / delegationDepth>0），即使 DB 看似普通也不得选
    h.addSession({
      uid: "s_host_sub_origin", hostId: "hs-host-sub-origin", botId: "bot-flag",
      lastSeenAt: "2026-12-31T12:12:00.000Z", hostItemExtra: { origin: "subagent" },
    });
    h.addSession({
      uid: "s_host_sub_depth", hostId: "hs-host-sub-depth", botId: "bot-flag",
      lastSeenAt: "2026-12-31T12:13:00.000Z", hostItemExtra: { delegationDepth: 2 },
    });
    // DB 有效但宿主 sessionController.list 已不存在
    h.addSession({ uid: "s_not_on_host", hostId: "hs-not-on-host", botId: "bot-flag", onHost: false, lastSeenAt: "2026-12-31T12:14:00.000Z" });
    // 普通根会话的标题可以任意（用户改名/null），标题不参与身份筛选；它们较旧，不敌下面的合法活跃候选
    h.addSession({ uid: "s_nondaily_task", hostId: "hs-nondaily-task", botId: "bot-flag", lastSeenAt: "2026-12-31T08:15:00.000Z", title: "跨端任务 · 改需求" });
    h.addSession({ uid: "s_nondaily_null_title", hostId: "hs-nondaily-null-title", botId: "bot-flag", lastSeenAt: "2026-12-31T08:16:00.000Z", title: null });

    // 合法候选：一个 idle（较旧）、一个 active（较新且标题被用户改过，不再是「超级肥鱼 · 日常」）
    h.addSession({ uid: "s_valid_idle", hostId: "hs-valid-idle", botId: "bot-flag", status: "idle", lastSeenAt: "2026-12-31T09:30:00.000Z", title: "超级肥鱼 · 日常" });
    h.addSession({ uid: "s_valid_1", hostId: "hs-valid-1", botId: "bot-flag", status: "active", lastSeenAt: "2026-12-31T10:00:00.000Z", title: "我的旗舰对话" });

    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.ok).toBe(true);
    expect(r.reply?.data).toEqual({
      session: { hostSessionId: "hs-valid-1", title: "我的旗舰对话", botId: "bot-flag" },
    });
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });

  it("无旗舰 BOT、旗舰 BOT 非 active 或全部会话非 active|idle 时返回 session:null（200），绝不建会话", async () => {
    const h1 = createHarness({ noFlagshipBot: true });
    h1.addSession({ uid: "u1", hostId: "hs-1", botId: "bot-flag" });
    const r1 = await h1.invoke("/home/daily-session");
    expect(r1.reply?.status).toBe(200);
    expect(r1.reply?.data).toEqual({ session: null });
    expect(h1.sessionController?.create).not.toHaveBeenCalled();

    const h2 = createHarness({ flagshipBotStatus: "retired" });
    h2.addSession({ uid: "u2", hostId: "hs-2", botId: "bot-flag" });
    const r2 = await h2.invoke("/home/daily-session");
    expect(r2.reply?.status).toBe(200);
    expect(r2.reply?.data).toEqual({ session: null });
    expect(h2.sessionController?.create).not.toHaveBeenCalled();

    const h3 = createHarness();
    h3.addSession({ uid: "u3", hostId: "hs-3", botId: "bot-flag", status: "closed" });
    const r3 = await h3.invoke("/home/daily-session");
    expect(r3.reply?.status).toBe(200);
    expect(r3.reply?.data).toEqual({ session: null });
    expect(h3.sessionController?.create).not.toHaveBeenCalled();
  });

  it("当 sessionController 只有 state 没有 list 时，也能通过 state 核实宿主会话真实存在", async () => {
    const h = createHarness({ omitList: true });
    seedStandardFlagship(h);
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.session?.hostSessionId).toBe("hs-flag-1");
    expect(h.sessionController?.state).toHaveBeenCalled();
  });

  it("ctx 直接属性（非 ctx.get）提供 sessionController 时同样可识别（safeService 双通道）", async () => {
    const h = createHarness({ directPropsOnlyCtx: true });
    seedStandardFlagship(h);
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.session?.hostSessionId).toBe("hs-flag-1");
  });

  it("controlDb 未注入时走 engine 只读回退且仍严格筛选旗舰普通会话", async () => {
    const h = createHarness({ omitControlDb: true });
    h.addSession({ uid: "o1", hostId: "hs-other", botId: "bot-other", lastSeenAt: "2026-12-31T12:00:00.000Z" });
    h.addSession({ uid: "f1", hostId: "hs-flag-ok", botId: "bot-flag", status: "idle", lastSeenAt: "2026-12-31T10:00:00.000Z" });
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.session?.hostSessionId).toBe("hs-flag-ok");
  });

  it("engine 回退路径同样按最近活跃（而非字母序）挑选会话", async () => {
    const h = createHarness({ omitControlDb: true });
    h.addSession({ uid: "aaa_old", hostId: "hs-aaa-old", botId: "bot-flag", status: "active", lastSeenAt: "2026-12-31T08:00:00.000Z" });
    h.addSession({ uid: "zzz_new", hostId: "hs-zzz-new", botId: "bot-flag", status: "idle", lastSeenAt: "2026-12-31T12:00:00.000Z" });
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.session?.hostSessionId).toBe("hs-zzz-new");
  });

  it("同一请求内多个候选的宿主存在性核实复用一次 sessionController.list 探测", async () => {
    const h = createHarness();
    // 最近三个候选在宿主侧均不可用（不存在/已归档/子代理），应回退到第四个合法候选
    h.addSession({ uid: "c_missing", hostId: "hs-c-missing", botId: "bot-flag", onHost: false, lastSeenAt: "2026-12-31T12:00:00.000Z" });
    h.addSession({ uid: "c_arch", hostId: "hs-c-arch", botId: "bot-flag", hostArchived: 1, lastSeenAt: "2026-12-31T11:00:00.000Z" });
    h.addSession({ uid: "c_sub", hostId: "hs-c-sub", botId: "bot-flag", lastSeenAt: "2026-12-31T10:00:00.000Z", hostItemExtra: { origin: "subagent" } });
    h.addSession({ uid: "c_ok", hostId: "hs-c-ok", botId: "bot-flag", status: "idle", lastSeenAt: "2026-12-31T09:00:00.000Z" });
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.data.session?.hostSessionId).toBe("hs-c-ok");
    const listMock = h.sessionController?.list;
    expect(listMock).toHaveBeenCalledTimes(1);
  });
});

describe("旗舰身份加固：ghost project_id 永不选中；标题不是身份契约", () => {
  function seedGhostTargets(h: Harness): void {
    // 1) 解绑 membership（membership 行已删）但 sf_sessions.project_id 仍残留
    h.addSession({
      uid: "s_ghost_unbind", hostId: "hs-ghost-unbind", botId: "bot-flag",
      projectId: "proj-1", lastSeenAt: "2026-12-31T15:00:00.000Z",
    });
    // 2) membership 已归档（status='archived'，旧 NOT EXISTS active 拦不住）但 project_id 仍非空
    h.addSession({
      uid: "s_ghost_arch_mem", hostId: "hs-ghost-arch-mem", botId: "bot-flag",
      projectId: "proj-1", lastSeenAt: "2026-12-31T14:59:00.000Z",
    });
    h.addMembership("s_ghost_arch_mem", "pm", "archived");
    // 3) membership 已移除/失效（status='removed'）但 project_id 仍非空
    h.addSession({
      uid: "s_ghost_removed_mem", hostId: "hs-ghost-removed-mem", botId: "bot-flag",
      projectId: "proj-2", lastSeenAt: "2026-12-31T14:58:00.000Z",
    });
    h.addMembership("s_ghost_removed_mem", "worker", "removed");
  }

  it("GET 跳过三类 ghost project_id（无活跃 membership），只选日常专属会话；仅有 ghost 时 session:null 且不自动建会话", async () => {
    const h = createHarness();
    seedGhostTargets(h);
    h.addSession({
      uid: "s_daily_ok", hostId: "hs-daily-ok", botId: "bot-flag",
      status: "active", lastSeenAt: "2026-12-31T10:00:00.000Z",
    });
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data).toEqual({
      session: { hostSessionId: "hs-daily-ok", title: "超级肥鱼 · 日常", botId: "bot-flag" },
    });
    expect(h.sessionController?.create).not.toHaveBeenCalled();

    const onlyGhost = createHarness();
    seedGhostTargets(onlyGhost);
    const r2 = await onlyGhost.invoke("/home/daily-session");
    expect(r2.reply?.status).toBe(200);
    expect(r2.reply?.data).toEqual({ session: null });
    expect(onlyGhost.sessionController?.create).not.toHaveBeenCalled();
  });

  it("目标发现不按标题排除：其它标题/null/空串/尾空格/近似标题的旗舰普通根会话按最近活跃被选中，无需名为「日常」", async () => {
    const h = createHarness();
    const badTitles: Array<string | null> = [
      "跨端任务 · 视频生产",
      "超级肥鱼 · 主对话",
      "日常",
      "超级肥鱼日常",
      "",
      null,
      "超级肥鱼 · 日常 ",
    ];
    badTitles.forEach((title, i) => {
      h.addSession({
        uid: `s_nondaily_${i}`, hostId: `hs-nondaily-${i}`, botId: "bot-flag",
        title, projectId: null, status: "active", lastSeenAt: `2026-12-31T16:00:0${i}.000Z`,
      });
    });
    h.addSession({
      uid: "s_dedicated_older", hostId: "hs-dedicated-older", botId: "bot-flag",
      title: "超级肥鱼 · 日常", lastSeenAt: "2026-12-31T09:00:00.000Z",
    });
    const r = await h.invoke("/home/daily-session");
    // 最新的普通根会话（index 6，title 带尾空格）被选中，而不是更旧但标题为「超级肥鱼 · 日常」的会话
    expect(r.reply?.data?.session?.hostSessionId).toBe("hs-nondaily-6");

    const onlyNonDaily = createHarness();
    badTitles.forEach((title, i) => {
      onlyNonDaily.addSession({
        uid: `only_nd_${i}`, hostId: `only-nd-${i}`, botId: "bot-flag",
        title, projectId: null, lastSeenAt: `2026-12-31T16:10:0${i}.000Z`,
      });
    });
    const r2 = await onlyNonDaily.invoke("/home/daily-session");
    expect(r2.reply?.data?.session?.hostSessionId).toBe("only-nd-6");
    expect(r2.reply?.data?.session?.title).toBe("超级肥鱼 · 日常");
    expect(onlyNonDaily.sessionController?.create).not.toHaveBeenCalled();
  });

  it("ghost project_id 的 send/messages 一律拒绝；任意标题的合法普通旗舰根会话可读可发", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    seedGhostTargets(h);
    h.addSession({
      uid: "s_other_title", hostId: "hs-other-title", botId: "bot-flag",
      title: "跨端任务普通会话", projectId: null, lastSeenAt: "2026-12-31T16:30:00.000Z",
    });

    const badRefs = [
      "hs-ghost-unbind", "s_ghost_unbind",
      "hs-ghost-arch-mem", "s_ghost_arch_mem",
      "hs-ghost-removed-mem", "s_ghost_removed_mem",
    ];
    for (let i = 0; i < badRefs.length; i += 1) {
      const ref = badRefs[i]!;
      const s = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: ref, text: `不该投递给 ${ref}`, requestId: `ghost-send-req-${i}` },
      });
      expect(s.reply?.status).toBe(403);
      expect(s.reply?.ok).toBe(false);
      expect(s.reply?.data).toBeNull();
      expect(s.reply?.data?.admitted).not.toBe(true);
      expect(s.reply?.error?.code).toBe("DAILY_SESSION_INVALID_TARGET");

      const m = await h.invoke("/home/daily-session/messages", { query: { sessionId: ref } });
      expect(m.reply?.status).toBe(403);
      expect(m.reply?.ok).toBe(false);
      expect(m.reply?.data).toBeNull();
      expect(m.reply?.error?.code).toBe("DAILY_SESSION_NOT_FLAGSHIP");
    }
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
    expect(h.trace.includes("persistence.open")).toBe(false);
    expect(h.trace.includes("sessionQuery.observeSession")).toBe(false);
    expect(h.readSpyRecords).toHaveLength(0);

    // 非「日常」标题的普通旗舰根会话（hs-other-title）是同一身份的合法目标：可读可发
    const readable = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-other-title" } });
    expect(readable.reply?.status).toBe(200);
    expect(readable.reply?.data?.sessionId).toBe("hs-other-title");
    const sendOther = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-other-title", text: "给改过名的旗舰会话", requestId: "ghost-send-req-0" },
    });
    expect(sendOther.reply?.status).toBe(200);
    expect(sendOther.reply?.data).toMatchObject({
      admitted: true, sessionId: "hs-other-title", requestId: "ghost-send-req-0", deduplicated: false,
    });
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(1);

    // 被拒绝的 ghost 目标 requestId 未污染/未消耗幂等表：同一 requestId 投向合法专属会话可正常投递
    const validAfterGhost = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "投向合法专属日常会话", requestId: "ghost-send-req-valid" },
    });
    expect(validAfterGhost.reply?.status).toBe(200);
    expect(validAfterGhost.reply?.data).toMatchObject({
      admitted: true, sessionId: "hs-flag-1", requestId: "ghost-send-req-valid", deduplicated: false,
    });
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(2);
  });

  it("controlDb 未注入走 engine 回退时，同样排除 ghost projectId，且不以标题排除合法根会话", async () => {
    const h = createHarness({ omitControlDb: true });
    h.addSession({ uid: "e_ghost", hostId: "hs-e-ghost", botId: "bot-flag", projectId: "proj-9", lastSeenAt: "2026-12-31T17:00:00.000Z" });
    h.addSession({ uid: "e_task", hostId: "hs-e-task", botId: "bot-flag", title: "跨端任务会话", lastSeenAt: "2026-12-31T16:59:00.000Z" });
    h.addSession({ uid: "e_daily", hostId: "hs-e-daily", botId: "bot-flag", title: "超级肥鱼 · 日常", lastSeenAt: "2026-12-31T08:00:00.000Z" });
    const r = await h.invoke("/home/daily-session");
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data?.session?.hostSessionId).toBe("hs-e-task");
  });

  it("open 复用最近可用的旗舰普通根会话（标题任意、ghost 永不参与）；确无可用会话时才显式创建并落账", async () => {
    // A. ghost 与普通根会话并存 → 复用更新的普通根会话（标题不是「日常」），绝不 create、绝不复用 ghost
    const hA = createHarness();
    seedGhostTargets(hA);
    hA.addSession({ uid: "a_task", hostId: "hs-a-task", botId: "bot-flag", title: "跨端任务", lastSeenAt: "2026-12-31T15:30:00.000Z" });
    hA.addSession({ uid: "a_daily", hostId: "hs-a-daily", botId: "bot-flag", title: "超级肥鱼 · 日常", lastSeenAt: "2026-12-31T08:00:00.000Z" });
    const openA = await hA.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-dedicated-reuse-1" } });
    expect(openA.reply?.status).toBe(200);
    expect(openA.reply?.data).toMatchObject({ reused: true, created: false, hostSessionId: "hs-a-task", requestId: "open-dedicated-reuse-1" });
    expect(openA.reply?.data?.session?.hostSessionId).toBe("hs-a-task");
    expect(openA.reply?.data?.session?.title).toBe("跨端任务");
    expect(hA.sessionController?.create).not.toHaveBeenCalled();

    // B. 只有 ghost（project_id 残留）→ 都不可用，显式 create 新会话并落 project_id 为空的旗舰归属
    const hB = createHarness();
    seedGhostTargets(hB);
    const openB = await hB.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-dedicated-create-1" } });
    expect(openB.reply?.status).toBe(200);
    expect(openB.reply?.data).toMatchObject({ reused: false, created: true, requestId: "open-dedicated-create-1" });
    const createdHostId = String(openB.reply?.data?.hostSessionId ?? "");
    expect(createdHostId.length).toBeGreaterThan(0);
    expect(createdHostId.startsWith("hs-ghost-")).toBe(false);
    expect(hB.sessionController?.create).toHaveBeenCalledTimes(1);

    const dbRow = hB.sqlite.prepare("SELECT title, project_id FROM sf_sessions WHERE session_id = ?")
      .get(createdHostId) as Record<string, unknown>;
    expect(dbRow.title).toBe("超级肥鱼 · 日常");
    expect(dbRow.project_id).toBeNull();

    const listed = await hB.invoke("/home/daily-session");
    expect(listed.reply?.data?.session?.hostSessionId).toBe(createdHostId);
    expect(listed.reply?.data?.session?.title).toBe("超级肥鱼 · 日常");
  });
});

describe("GET /home/daily-session/messages：强校验、过滤、排序、游标与有界读取", () => {
  it("非旗舰/跨 BOT/房间/子代理/已关闭/已归档/宿主不存在的 sessionId 全部拒绝且不读事件", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    h.addSession({ uid: "bad_bot", hostId: "hs-bad-bot", botId: "bot-other" });
    h.addSession({ uid: "bad_room", hostId: "hs-bad-room", botId: "bot-flag", sessionKey: "room:r1" });
    h.addSession({ uid: "bad_child", hostId: "hs-bad-child", botId: "bot-flag", parentUid: "ses_flag_1" });
    h.addSession({ uid: "bad_closed", hostId: "hs-bad-closed", botId: "bot-flag", status: "closed" });
    h.addSession({ uid: "bad_arch", hostId: "hs-bad-arch", botId: "bot-flag", hostArchived: 1 });
    h.addSession({ uid: "bad_lost", hostId: "hs-bad-lost", botId: "bot-flag", status: "lost" });
    h.addSession({ uid: "bad_role", hostId: "hs-bad-role", botId: "bot-flag" });
    h.addMembership("bad_role", "worker", "active");
    h.addSession({ uid: "bad_missing_host", hostId: "hs-missing-host", botId: "bot-flag", onHost: false });

    const badIds = [
      "hs-bad-bot", "hs-bad-room", "hs-bad-child", "hs-bad-closed", "hs-bad-arch",
      "hs-bad-lost", "hs-bad-role", "hs-missing-host", "hs-does-not-exist-anywhere", "",
    ];
    for (const sid of badIds) {
      const r = await h.invoke("/home/daily-session/messages", { query: { sessionId: sid } });
      expect(r.handled).toBe(true);
      expect([403, 404]).toContain(r.reply?.status);
      expect(r.reply?.ok).toBe(false);
      expect(r.reply?.error?.code).toBe("DAILY_SESSION_NOT_FLAGSHIP");
      expect(r.reply?.data).toBeNull();
    }
    expect(h.trace.includes("persistence.open")).toBe(false);
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
  });

  it("只映射真实用户文本与助手最终文本，过滤系统/注入/思考/工具流/内部提示词，seq 升序且工具计数正确", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const t0 = Date.parse("2026-12-31T10:00:00.000Z");
    h.events.set("hs-flag-1", [
      { type: "system/message", seq: 0, time: t0, data: { message: { content: [{ type: "text", text: "INTERNAL_SYSTEM_PROMPT_LEAK" }] } } },
      { type: "request/header", seq: 1, time: t0 + 1, data: { header: { systemPrompt: "CONFIDENTIAL_HEADER_LEAK" } } },
      { type: "user/message", seq: 2, time: t0 + 2, data: { id: "msg-u1", role: "user", content: [{ type: "text", text: "你好，肥鱼" }], source: { kind: "user" } } },
      { type: "user/message", seq: 3, time: t0 + 3, data: { id: "msg-inj", role: "user", content: [{ type: "text", text: "INJECTED_REMINDER_LEAK" }], source: { kind: "context-injector" } } },
      { type: "assistant/message", seq: 4, time: t0 + 4, data: { message: { id: "msg-a-step1", role: "assistant", content: [{ type: "reasoning", text: "THINKING_STEP1_LEAK" }, { type: "tool-call", name: "bash", arguments: "SECRET_TOOL_ARGS_1" }], source: { kind: "model" } }, stream: [{ text: "RAW_STREAM_LEAK" }] } },
      { type: "tool/call", seq: 5, time: t0 + 5, data: { turn: 1, step: 1, callId: "call-1", name: "read_file", arguments: "SECRET_TOOL_PATH" } },
      { type: "tool/result", seq: 6, time: t0 + 6, data: { message: { id: "tr-1", role: "tool", content: [{ type: "text", text: "TOOL_RESULT_SECRET_BODY" }] } } },
      { type: "assistant/message", seq: 7, time: t0 + 7, data: { message: { id: "msg-a-final", role: "assistant", content: [{ type: "reasoning", text: "THINKING_FINAL_LEAK" }, { type: "text", text: "已经帮你查好了" }, { type: "tool-call", name: "bash", arguments: "SECRET_TOOL_ARGS_2" }], source: { kind: "model" } }, stream: [{ text: "RAW_STREAM_DELTA_LEAK" }] } },
      { type: "assistant/attempt", seq: 8, time: t0 + 8, data: { stream: [{ text: "FAILED_ATTEMPT_LEAK" }] } },
      { type: "user/message", seq: 9, time: t0 + 9, data: { id: "msg-u2", role: "user", content: [{ type: "text", text: "太棒了，再总结一句" }], source: { kind: "user" } } },
      { type: "assistant/message", seq: 10, time: t0 + 10, data: { message: { id: "msg-a2", role: "assistant", content: [{ type: "text", text: "一切顺利。" }], source: { kind: "model" } } } },
    ]);

    const r = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1" } });
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.ok).toBe(true);
    expect(r.reply?.data.sessionId).toBe("hs-flag-1");
    const msgs = r.reply?.data.messages as Array<Record<string, unknown>>;
    expect(msgs.map((m) => m.seq)).toEqual([2, 7, 9, 10]);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(msgs.map((m) => m.text)).toEqual(["你好，肥鱼", "已经帮你查好了", "太棒了，再总结一句", "一切顺利。"]);
    for (const m of msgs) {
      expect(typeof m.id).toBe("string");
      expect(typeof m.createdAt).toBe("string");
      expect(Number.isNaN(Date.parse(String(m.createdAt)))).toBe(false);
      expect(["user", "assistant"]).toContain(m.role);
    }
    expect(msgs[1]?.toolCount).toBe(1);
    expect(msgs[3]?.toolCount).toBe(0);
    expect(typeof r.reply?.data.lastSeq).toBe("number");
    expect(r.reply?.data.lastSeq).toBeGreaterThanOrEqual(10);

    const rawJson = JSON.stringify(r.reply);
    for (const leak of [
      "INTERNAL_SYSTEM_PROMPT_LEAK", "CONFIDENTIAL_HEADER_LEAK", "INJECTED_REMINDER_LEAK",
      "THINKING_STEP1_LEAK", "SECRET_TOOL_ARGS_1", "SECRET_TOOL_PATH", "TOOL_RESULT_SECRET_BODY",
      "THINKING_FINAL_LEAK", "SECRET_TOOL_ARGS_2", "RAW_STREAM_DELTA_LEAK", "FAILED_ATTEMPT_LEAK",
    ]) {
      expect(rawJson).not.toContain(leak);
    }
    expect(getLastHandles(h).some((hd) => hd.closed === true)).toBe(true);
  });

  it("支持 after 增量游标（仅 seq > after）与 limit（默认 50、上限 100、首屏取最近）", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const log: Array<Record<string, unknown>> = [];
    // 130 条用户消息，中间夹杂大量工具事件以验证 limit 作用于消息而非原始事件
    for (let i = 0; i < 130; i += 1) {
      const baseSeq = i * 3;
      log.push({ type: "user/message", seq: baseSeq, time: 1_700_000_000_000 + baseSeq, data: { id: `u-${i}`, role: "user", content: [{ type: "text", text: `第${i}条` }], source: { kind: "user" } } });
      log.push({ type: "tool/call", seq: baseSeq + 1, time: 1_700_000_000_001, data: { callId: `c-${i}`, name: "x", arguments: "{}" } });
      log.push({ type: "tool/result", seq: baseSeq + 2, time: 1_700_000_000_002, data: { message: { role: "tool", content: [{ type: "text", text: "noise" }] } } });
    }
    h.events.set("hs-flag-1", log);

    // 默认 50 条最近消息
    const def = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1" } });
    expect(def.reply?.status).toBe(200);
    expect(def.reply?.data.messages).toHaveLength(50);
    expect(def.reply?.data.messages[0].text).toBe("第80条");
    expect(def.reply?.data.messages[49].text).toBe("第129条");
    expect(def.reply?.data.lastSeq).toBeGreaterThanOrEqual(389);

    // 上限 100
    const cap = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1", limit: 999 } });
    expect(cap.reply?.status).toBe(200);
    expect(cap.reply?.data.messages.length).toBeLessThanOrEqual(100);
    expect(cap.reply?.data.messages).toHaveLength(100);

    // 指定小 limit
    const five = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1", limit: 5 } });
    expect(five.reply?.data.messages.map((m: any) => m.text)).toEqual(["第125条", "第126条", "第127条", "第128条", "第129条"]);

    // after 游标只返回严格大于 after 的消息
    const afterVal = five.reply?.data.messages[2].seq; // 第127条 seq = 381
    const inc = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1", after: afterVal } });
    expect(inc.reply?.status).toBe(200);
    expect(inc.reply?.data.messages.every((m: any) => m.seq > Number(afterVal))).toBe(true);
    expect(inc.reply?.data.messages.map((m: any) => m.text)).toEqual(["第128条", "第129条"]);

    // 追加新消息后增量拉取只拿到新消息
    log.push({ type: "user/message", seq: 390, time: 1_700_000_001_000, data: { id: "u-new", role: "user", content: [{ type: "text", text: "新追加" }], source: { kind: "user" } } });
    log.push({ type: "assistant/message", seq: 391, time: 1_700_000_001_100, data: { message: { id: "a-new", role: "assistant", content: [{ type: "text", text: "新回复" }] } } });
    const poll = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1", after: inc.reply?.data.lastSeq } });
    expect(poll.reply?.status).toBe(200);
    expect(poll.reply?.data.messages.map((m: any) => m.text)).toEqual(["新追加", "新回复"]);
    expect(poll.reply?.data.lastSeq).toBe(391);
  });

  it("大日志只做有界尾读（绝不无参 read 或整库读取）并关闭句柄", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const big: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 12000; i += 1) {
      big.push({ type: "user/message", seq: i, time: 1_700_000_000_000 + i, data: { id: `u-${i}`, role: "user", content: [{ type: "text", text: `消息${i}` }], source: { kind: "user" } } });
    }
    h.events.set("hs-flag-1", big);
    const r = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1", limit: 20 } });
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.messages).toHaveLength(20);
    expect(r.reply?.data.messages.at(-1).text).toBe("消息11999");

    const handles = h.lastHandles.filter((hd) => hd.header?.id === "hs-flag-1");
    expect(handles.length).toBeGreaterThan(0);
    const recs = h.readSpyRecords.filter((x) => x.hostSessionId === "hs-flag-1");
    expect(recs.length).toBeGreaterThan(0);
    for (const call of recs) {
      expect(call.args.length).toBeGreaterThanOrEqual(2);
      expect(typeof call.args[1]).toBe("number");
      expect(Number(call.args[1])).toBeGreaterThan(0);
      expect(Number(call.args[1])).toBeLessThanOrEqual(5000);
    }
    expect(handles.some((hd) => hd.closed === true)).toBe(true);
  });

  it("sessionPersistence.open 不可用时回退 sessionQuery.observeSession({ projectionMode: 'none' }) 并释放租约", async () => {
    const h = createHarness({ omitPersistence: true });
    seedStandardFlagship(h);
    h.events.set("hs-flag-1", [
      { type: "user/message", seq: 0, time: 1000, data: { id: "u0", role: "user", content: [{ type: "text", text: "走 observe" }], source: { kind: "user" } } },
      { type: "assistant/message", seq: 1, time: 2000, data: { message: { id: "a0", role: "assistant", content: [{ type: "text", text: "收到" }] } } },
    ]);
    const r = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-flag-1" } });
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data.messages.map((m: any) => m.text)).toEqual(["走 observe", "收到"]);
    const calls = h.observeCalls;
    expect(calls.some((c) => c.hostSessionId === "hs-flag-1" && c.opts?.projectionMode === "none")).toBe(true);
    expect(h.getDisposeCount()).toBeGreaterThanOrEqual(1);
  });
});

describe("POST /home/daily-session/send：幂等、参数校验、投递与失败诚实上报", () => {
  it("同 requestId 第二次请求直接返回首次成功回执并 deduplicated:true，绝不二次 prompt；并发亦只调一次", async () => {
    let resolvePrompt: ((v: unknown) => void) | null = null;
    const gate = new Promise<unknown>((resolve) => { resolvePrompt = resolve; });
    let calls = 0;
    const h = createHarness({
      promptImpl: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return { accepted: true };
      },
    });
    seedStandardFlagship(h);

    const p1 = h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "帮我整理一下", requestId: "idem-concurrent-1" },
    });
    const p2 = h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "帮我整理一下", requestId: "idem-concurrent-1" },
    });
    await new Promise((r) => setTimeout(r, 10));
    resolvePrompt!({ accepted: true });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.reply?.status).toBe(200);
    expect(r2.reply?.status).toBe(200);
    expect(r1.reply?.data.admitted).toBe(true);
    expect(r2.reply?.data.admitted).toBe(true);
    expect(r1.reply?.data.deduplicated || r2.reply?.data.deduplicated).toBe(true);

    // 第三次串行重试
    const r3 = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "帮我整理一下", requestId: "idem-concurrent-1" },
    });
    expect(r3.reply?.status).toBe(200);
    expect(r3.reply?.data).toMatchObject({
      admitted: true,
      sessionId: "hs-flag-1",
      requestId: "idem-concurrent-1",
      message: "已送入超级肥鱼会话",
      deduplicated: true,
    });
    expect(calls).toBe(1);
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(1);
  });

  it("同 requestId 换目标或换文本时拒绝冲突且不重放 prompt", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    h.addSession({ uid: "ses_flag_2", hostId: "hs-flag-2", botId: "bot-flag", lastSeenAt: "2026-12-31T08:30:00.000Z" });
    const first = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "原文", requestId: "req-conflict-1" },
    });
    expect(first.reply?.status).toBe(200);
    const diffText = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "改写", requestId: "req-conflict-1" },
    });
    expect(diffText.reply?.status).toBeGreaterThanOrEqual(400);
    const diffTarget = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-2", text: "原文", requestId: "req-conflict-1" },
    });
    expect(diffTarget.reply?.status).toBeGreaterThanOrEqual(400);
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(1);
  });

  it("进程内有界幂等 Map：容量不少于 500 且确有上限淘汰", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    // 发送 500 个不同 requestId（全新 deps 隔离）
    for (let i = 0; i < 500; i += 1) {
      const r = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: `m${i}`, requestId: `cap-req-${i}` },
      });
      expect(r.reply?.status).toBe(200);
      expect(r.reply?.data.deduplicated).not.toBe(true);
    }
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(500);
    // 第 0 个仍在缓存中：重放不再调用 prompt
    const hit = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "m0", requestId: "cap-req-0" },
    });
    expect(hit.reply?.status).toBe(200);
    expect(hit.reply?.data.deduplicated).toBe(true);
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(500);

    // 继续灌入至 1200 个，最早的 cap-req-0 应已被有界淘汰（容量有上限）
    for (let i = 500; i < 1200; i += 1) {
      await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: `m${i}`, requestId: `cap-req-${i}` },
      });
    }
    const before = (h.sessionController?.prompt as any).mock.calls.length as number;
    await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "m0", requestId: "cap-req-0" },
    });
    const after = (h.sessionController?.prompt as any).mock.calls.length as number;
    expect(after).toBe(before + 1);
  }, 30_000);

  it("强校验目标：非旗舰/跨BOT/房间/归档/子代理/宿主不存在目标返回非2xx 与 DAILY_SESSION_INVALID_TARGET 且不调 prompt", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    h.addSession({ uid: "bad1", hostId: "hs-other", botId: "bot-other" });
    h.addSession({ uid: "bad2", hostId: "hs-room", botId: "bot-flag", sessionKey: "room:abc" });
    h.addSession({ uid: "bad3", hostId: "hs-sub", botId: "bot-flag", host: "subagent" });
    h.addSession({ uid: "bad4", hostId: "hs-arch", botId: "bot-flag", hostArchived: 1 });
    h.addSession({ uid: "bad5", hostId: "hs-closed", botId: "bot-flag", status: "closed" });
    h.addSession({ uid: "bad6", hostId: "hs-ghost", botId: "bot-flag", onHost: false });

    const targets = ["hs-other", "hs-room", "hs-sub", "hs-arch", "hs-closed", "hs-ghost", "hs-unknown"];
    for (let i = 0; i < targets.length; i += 1) {
      const r = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: targets[i], text: "hello", requestId: `bad-target-${i}` },
      });
      expect(r.reply?.status).toBeGreaterThanOrEqual(400);
      expect(r.reply?.ok).toBe(false);
      expect(r.reply?.error?.code).toBe("DAILY_SESSION_INVALID_TARGET");
      expect(r.reply?.data?.admitted).not.toBe(true);
    }
    const noSid = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { text: "hello", requestId: "bad-target-nosid" },
    });
    expect(noSid.reply?.status).toBeGreaterThanOrEqual(400);
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
  });

  it("非法/空白/超长文本与缺失或非法 requestId 全部拒绝且不投递", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const badTexts: unknown[] = ["", "   \n\t ", undefined, 123, null, "x".repeat(20_001)];
    for (let i = 0; i < badTexts.length; i += 1) {
      const r = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: badTexts[i], requestId: `bad-text-${i}` },
      });
      expect(r.reply?.status).toBe(400);
      expect(r.reply?.ok).toBe(false);
    }
    const badReqIds: unknown[] = [undefined, "", "   ", 42, null, "x".repeat(200), "bad id with space"];
    for (let i = 0; i < badReqIds.length; i += 1) {
      const r = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: "你好", requestId: badReqIds[i] },
      });
      expect(r.reply?.status).toBe(400);
      expect(r.reply?.ok).toBe(false);
    }
    expect(h.sessionController?.prompt).not.toHaveBeenCalled();
  });

  it("合法投递调用 prompt 传 queue + text 与 AbortSignal，成功仅承诺已入队不伪称已回复；边界 20000 字可通过", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const longText = "好".repeat(20_000);
    const r = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: longText, requestId: "req-valid-20000" },
    });
    expect(r.reply?.status).toBe(200);
    expect(r.reply?.data).toMatchObject({
      admitted: true,
      sessionId: "hs-flag-1",
      requestId: "req-valid-20000",
      message: "已送入超级肥鱼会话",
    });
    expect(r.reply?.data).not.toHaveProperty("reply");
    expect(r.reply?.data).not.toHaveProperty("assistantText");
    const promptMock = h.sessionController?.prompt;
    expect(promptMock).toHaveBeenCalledTimes(1);
    const [arg0, arg1] = promptMock.mock.calls[0];
    expect(arg0).toEqual({
      requestId: "req-valid-20000",
      sessionId: "hs-flag-1",
      mode: "queue",
      content: [{ type: "text", text: longText }],
    });
    expect(arg1).toBeInstanceOf(AbortSignal);
  });

  it("prompt 抛错返回 502/503 且 message 脱敏（无堆栈/无敏感路径/token），不误报成功也不缓存失败", async () => {
    let shouldFail = true;
    const h = createHarness({
      promptImpl: async () => {
        if (shouldFail) {
          throw new Error("connect ECONNREFUSED at I:\\private\\db\\secret.sqlite Bearer skSecretToken123456");
        }
        return { accepted: true };
      },
    });
    seedStandardFlagship(h);
    const failRes = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "测试失败", requestId: "req-fail-retry-1" },
    });
    expect([502, 503]).toContain(failRes.reply?.status);
    expect(failRes.reply?.ok).toBe(false);
    expect(failRes.reply?.data?.admitted).not.toBe(true);
    const errMsg = failRes.reply?.error?.message ?? "";
    expect(errMsg.length).toBeGreaterThan(0);
    expect(errMsg).not.toContain("I:\\private");
    expect(errMsg).not.toContain("skSecretToken123456");
    expect(errMsg).not.toContain("\n    at ");

    // 失败后同 requestId 允许重试成功（未把失败缓存成成功回执）
    shouldFail = false;
    const okRes = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "测试失败", requestId: "req-fail-retry-1" },
    });
    expect(okRes.reply?.status).toBe(200);
    expect(okRes.reply?.data.admitted).toBe(true);
    expect(h.sessionController?.prompt).toHaveBeenCalledTimes(2);
  });

  it("prompt 返回 accepted:false / 宿主 sessionController 缺失或 prompt 方法缺失时返回非2xx 且不报 admitted", async () => {
    const h1 = createHarness({ promptImpl: async () => ({ accepted: false, reason: "model unavailable" }) });
    seedStandardFlagship(h1);
    const r1 = await h1.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "hi", requestId: "req-rejected-1" },
    });
    expect(r1.reply?.status).toBeGreaterThanOrEqual(400);
    expect(r1.reply?.ok).toBe(false);
    expect(r1.reply?.data?.admitted).not.toBe(true);

    const h2 = createHarness({ omitPrompt: true });
    seedStandardFlagship(h2);
    const r2 = await h2.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "hi", requestId: "req-noprompt-1" },
    });
    expect([502, 503]).toContain(r2.reply?.status);

    const h3 = createHarness({ omitSessionController: true });
    seedStandardFlagship(h3);
    const r3 = await h3.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-flag-1", text: "hi", requestId: "req-nocontroller-1" },
    });
    expect(r3.reply?.status).toBeGreaterThanOrEqual(400);
  });
});

describe("runSendPrompt 严格入队确认（只认 true 或 accepted:true）与幂等边界", () => {
  it("仅 raw===true、{accepted:true}、{accepted:true,admitted:true,ok:true} 返回 200 admitted:true；同 requestId 重放幂等不二次 prompt", async () => {
    const positives: Array<{ label: string; value: unknown }> = [
      { label: "boolean-true", value: true },
      { label: "accepted-true", value: { accepted: true } },
      { label: "dsh-host-accepted-admitted", value: { accepted: true, admitted: true, ok: true } },
    ];
    let current: unknown = true;
    const h = createHarness({ promptImpl: async () => current });
    seedStandardFlagship(h);

    for (let i = 0; i < positives.length; i += 1) {
      const item = positives[i]!;
      current = item.value;
      const requestId = `admit-pos-${i}`;
      const before = (h.sessionController?.prompt as any).mock.calls.length as number;

      const first = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: `正向投递 ${item.label}`, requestId },
      });
      expect(first.reply?.status).toBe(200);
      expect(first.reply?.ok).toBe(true);
      expect(first.reply?.data).toMatchObject({
        admitted: true, sessionId: "hs-flag-1", requestId, deduplicated: false,
      });

      const replay = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: `正向投递 ${item.label}`, requestId },
      });
      expect(replay.reply?.status).toBe(200);
      expect(replay.reply?.data).toMatchObject({
        admitted: true, sessionId: "hs-flag-1", requestId, deduplicated: true,
      });

      // 两次 HTTP 请求只触发一次宿主 prompt（幂等命中不二次 prompt）
      const after = (h.sessionController?.prompt as any).mock.calls.length as number;
      expect(after - before).toBe(1);
    }
  });

  it("false/undefined/{}/缺accepted/accepted:false/ok:false及其他任何对象全部 502 且不伪造成功、单次请求不二次 prompt、保留宿主真实原因", async () => {
    const negatives: Array<{ label: string; value: unknown; reasonPart?: string }> = [
      { label: "boolean-false", value: false },
      { label: "undefined", value: undefined },
      { label: "empty-object", value: {} },
      { label: "missing-accepted-with-ok-true", value: { ok: true } },
      { label: "missing-accepted-generic-object", value: { sessionId: "hs-flag-1", queued: true } },
      { label: "accepted-false-with-reason", value: { accepted: false, reason: "model unavailable: no healthy provider" }, reasonPart: "model unavailable: no healthy provider" },
      { label: "accepted-false-no-reason", value: { accepted: false } },
      { label: "ok-false-with-reason", value: { ok: false, reason: "host queue rejected: policy denied" }, reasonPart: "host queue rejected: policy denied" },
      { label: "ok-false-with-error-object", value: { ok: false, error: { code: "session/agent-busy", message: "generation busy right now" } }, reasonPart: "generation busy right now" },
      { label: "ok-false-with-error-string", value: { ok: false, error: "writer-held by another process" }, reasonPart: "writer-held by another process" },
      { label: "accepted-string-true", value: { accepted: "true" } },
      { label: "accepted-number-1", value: { accepted: 1, ok: true } },
      { label: "null", value: null },
      { label: "array", value: [] },
      { label: "contradictory-accepted-true-ok-false", value: { accepted: true, ok: false, reason: "host contradictory ok:false rejection" }, reasonPart: "host contradictory ok:false rejection" },
    ];

    let current: unknown = {};
    const h = createHarness({ promptImpl: async () => current });
    seedStandardFlagship(h);

    for (let i = 0; i < negatives.length; i += 1) {
      const item = negatives[i]!;
      current = item.value;
      const requestId = `admit-neg-${i}`;
      const before = (h.sessionController?.prompt as any).mock.calls.length as number;
      const r = await h.invoke("/home/daily-session/send", {
        method: "POST",
        body: { sessionId: "hs-flag-1", text: `反例 ${item.label}`, requestId },
      });
      expect(r.reply?.status, item.label).toBe(502);
      expect(r.reply?.ok, item.label).toBe(false);
      expect(r.reply?.data, item.label).toBeNull();
      expect(r.reply?.data?.admitted, item.label).not.toBe(true);
      expect(r.reply?.error?.code, item.label).toBe("DAILY_SESSION_SEND_FAILED");
      expect(typeof r.reply?.error?.message, item.label).toBe("string");
      expect((r.reply?.error?.message ?? "").length, item.label).toBeGreaterThan(0);
      if (item.reasonPart) {
        expect(r.reply?.error?.message, item.label).toContain(item.reasonPart);
      }
      // 单次请求失败后后端绝不内部重试二次 prompt
      const after = (h.sessionController?.prompt as any).mock.calls.length as number;
      expect(after - before, item.label).toBe(1);
    }
  });

  it("未确认入队（如 {}）不写入成功幂等缓存：并发同 requestId 只 prompt 一次且都 502，改回 accepted:true 后同 requestId 重试成功且之后幂等命中", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let mode: "unconfirmed" | "accepted" = "unconfirmed";
    let calls = 0;
    const h = createHarness({
      promptImpl: async () => {
        calls += 1;
        if (calls === 1) await firstGate;
        return mode === "accepted" ? { accepted: true } : {};
      },
    });
    seedStandardFlagship(h);

    const body = { sessionId: "hs-flag-1", text: "幂等未确认边界", requestId: "idem-unconfirmed-req-1" };
    const p1 = h.invoke("/home/daily-session/send", { method: "POST", body });
    const p2 = h.invoke("/home/daily-session/send", { method: "POST", body });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(1);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    for (const r of [r1, r2]) {
      expect(r.reply?.status).toBe(502);
      expect(r.reply?.ok).toBe(false);
      expect(r.reply?.data?.admitted).not.toBe(true);
      expect(r.reply?.error?.code).toBe("DAILY_SESSION_SEND_FAILED");
    }
    expect(calls).toBe(1);

    // 宿主恢复并明确 accepted:true：同 requestId 重试真实成功（失败结果未被缓存为成功，也未永久锁死 requestId）
    mode = "accepted";
    const retryOk = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(retryOk.reply?.status).toBe(200);
    expect(retryOk.reply?.data).toMatchObject({
      admitted: true, sessionId: "hs-flag-1", requestId: "idem-unconfirmed-req-1", deduplicated: false,
    });
    expect(calls).toBe(2);

    // 成功之后同 requestId 同文重放命中缓存，不再二次 prompt；换文本则 409 冲突也不 prompt
    const afterSuccessReplay = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(afterSuccessReplay.reply?.status).toBe(200);
    expect(afterSuccessReplay.reply?.data).toMatchObject({ admitted: true, deduplicated: true });
    const conflict = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { ...body, text: "换文本但同 requestId" },
    });
    expect(conflict.reply?.status).toBe(409);
    expect(calls).toBe(2);
  });
});

describe("POST /home/daily-session/open：复用优先、显式创建、幂等与失败诚实", () => {
  it("已有活跃旗舰会话时直接复用不调用 create；同 requestId 重放带 deduplicated:true", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    const r1 = await h.invoke("/home/daily-session/open", {
      method: "POST",
      body: { requestId: "open-reuse-1" },
    });
    expect(r1.reply?.status).toBe(200);
    expect(r1.reply?.ok).toBe(true);
    const hostId1 = r1.reply?.data?.session?.hostSessionId ?? r1.reply?.data?.hostSessionId;
    expect(hostId1).toBe("hs-flag-1");
    expect(h.sessionController?.create).not.toHaveBeenCalled();

    const r2 = await h.invoke("/home/daily-session/open", {
      method: "POST",
      body: { requestId: "open-reuse-1" },
    });
    expect(r2.reply?.status).toBe(200);
    expect(r2.reply?.data?.deduplicated).toBe(true);
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });

  it("不同 requestId 但已有活跃旗舰会话时仍复查复用不新建", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    for (const rid of ["open-a-1", "open-a-2"]) {
      const r = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: rid } });
      expect(r.reply?.status).toBe(200);
      expect(h.sessionController?.create).not.toHaveBeenCalled();
    }
  });

  it("无活跃旗舰会话时按宿主真实契约 create（sessionId+agentPreset，不带 title；workspaceId/cwd 互斥），先落账、可读可发才返回成功；同 requestId 幂等", async () => {
    const h = createHarness();
    // 只有已关闭与归档的旧旗舰会话，以及他 BOT 会话
    h.addSession({ uid: "old_closed", hostId: "hs-old-closed", botId: "bot-flag", status: "closed" });
    h.addSession({ uid: "old_arch", hostId: "hs-old-arch", botId: "bot-flag", hostArchived: 1, lastSeenAt: "2026-12-31T11:00:00.000Z" });
    h.addSession({ uid: "other_bot_s", hostId: "hs-other-bot", botId: "bot-other", lastSeenAt: "2026-12-31T12:00:00.000Z" });


    const r1 = await h.invoke("/home/daily-session/open", {
      method: "POST",
      body: { requestId: "open-create-1" },
    });
    expect(r1.reply?.status).toBe(200);
    expect(r1.reply?.ok).toBe(true);
    const createMock = h.sessionController?.create;
    expect(createMock).toHaveBeenCalledTimes(1);
    const createArg = createMock.mock.calls[0][0];
    // DSH 0.4.1 SessionCreateRequest 只接受 workspaceId/cwd（互斥）、sessionId、agentPreset；title 走 rename
    expect(createArg.title).toBeUndefined();
    expect(createArg.agentPreset).toBe("standard");
    expect(typeof createArg.sessionId).toBe("string");
    expect(createArg.sessionId.length).toBeGreaterThan(0);
    expect(createArg.workspaceId !== undefined && createArg.cwd !== undefined).toBe(false);

    const hostId = r1.reply?.data?.session?.hostSessionId ?? r1.reply?.data?.hostSessionId;
    expect(typeof hostId).toBe("string");
    expect(hostId.length).toBeGreaterThan(0);


    // sf_sessions 中该会话已归属旗舰 BOT 且标题为「超级肥鱼 · 日常」
    const dbRow = h.sqlite.prepare("SELECT bot_id, title, host, status FROM sf_sessions WHERE session_id = ?")
      .get(hostId) as Record<string, unknown>;
    expect(dbRow).toBeTruthy();
    expect(String(dbRow.bot_id)).toBe("bot-flag");
    expect(String(dbRow.title)).toBe("超级肥鱼 · 日常");
    expect(String(dbRow.host)).toBe("dsh");
    // 宿主契约里没有 title 字段：真实标题通过 rename 设定，并已由本端落账为准
    expect(h.sessionController?.rename).toHaveBeenCalledWith(expect.objectContaining({ sessionId: hostId, title: "超级肥鱼 · 日常" }));

    // 同 requestId 重放幂等不重复 create
    const r2 = await h.invoke("/home/daily-session/open", {
      method: "POST",
      body: { requestId: "open-create-1" },
    });
    expect(r2.reply?.status).toBe(200);
    expect(r2.reply?.data?.deduplicated).toBe(true);
    expect(createMock).toHaveBeenCalledTimes(1);

    // 新建会话立即可被 GET /home/daily-session 找到（即便 host list 标 blank: true）且可 send
    const listed = await h.invoke("/home/daily-session");
    expect(listed.reply?.data?.session?.hostSessionId).toBe(hostId);
    expect(listed.reply?.data?.session?.botId).toBe("bot-flag");
    const sent = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: hostId, text: "第一条日常消息", requestId: "send-after-open-1" },
    });
    expect(sent.reply?.status).toBe(200);
    expect(sent.reply?.data.admitted).toBe(true);
  });

  it("open 缺 requestId 或非法 requestId 返回 400 且不调用 create", async () => {
    const h = createHarness();
    for (const rid of [undefined, "", "  ", 123, "x".repeat(200)]) {
      const r = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: rid } });
      expect(r.reply?.status).toBe(400);
      expect(r.reply?.ok).toBe(false);
    }
    expect(h.sessionController?.create).not.toHaveBeenCalled();
  });

  it("open 时 sessionController.create 抛错或无旗舰 BOT 时如实返回非2xx 不伪造会话", async () => {
    const h1 = createHarness({
      createImpl: async () => { throw new Error("create failed at C:\\Users\\secret\\session.json"); },
    });
    const r1 = await h1.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-fail-1" } });
    expect(r1.reply?.status).toBeGreaterThanOrEqual(400);
    expect(r1.reply?.ok).toBe(false);
    expect(r1.reply?.error?.message ?? "").not.toContain("C:\\Users\\secret");
    expect(r1.reply?.data?.session).toBeFalsy();

    const h2 = createHarness({ noFlagshipBot: true });
    const r2 = await h2.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-nobot-1" } });
    expect(r2.reply?.status).toBeGreaterThanOrEqual(400);
    expect(h2.sessionController?.create).not.toHaveBeenCalled();

    const h3 = createHarness({ omitSessionController: true });
    const r3 = await h3.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-nosvc-1" } });
    expect(r3.reply?.status).toBeGreaterThanOrEqual(400);
  });

  it("open 并发同 requestId 在无会话时也只调用一次 create", async () => {
    let resolveCreate: ((v: unknown) => void) | null = null;
    const gate = new Promise<unknown>((r) => { resolveCreate = r; });
    const h = createHarness({
      createImpl: async (req) => {
        await gate;
        return { sessionId: req.sessionId };
      },
    });
    const p1 = h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-conc-same-1" } });
    const p2 = h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "open-conc-same-1" } });
    await new Promise((r) => setTimeout(r, 10));
    expect(h.sessionController?.create).toHaveBeenCalledTimes(1);
    resolveCreate!({ sessionId: "session-conc-created-1" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.reply?.status).toBe(200);
    expect(r2.reply?.status).toBe(200);
    expect(h.sessionController?.create).toHaveBeenCalledTimes(1);
  });

  it("极简假 rctx（无 readJsonBodyOrReply / 无 sp）下 send 与 messages 仍可正确读取 body 与 query", async () => {
    const h = createHarness();
    seedStandardFlagship(h);
    h.events.set("hs-flag-1", [
      { type: "user/message", seq: 0, time: 1000, data: { id: "u0", role: "user", content: [{ type: "text", text: "极简" }], source: { kind: "user" } } },
    ]);

    const replies: SentReply[] = [];
    const baseMinimal: Record<string, unknown> = {
      method: "POST",
      subpath: "/home/daily-session/send",
      seg: ["home", "daily-session", "send"],
      isOwner: true,
      deps: h.deps,
      res: { destroyed: false },
      req: { method: "POST", url: `${DEFAULT_PANEL_API_PREFIX}/home/daily-session/send`, body: { sessionId: "hs-flag-1", text: "极简投递", requestId: "minimal-rctx-send-1" } },
      requireOwner: () => true,
      sendJson: (status: number, ok: boolean, data: unknown, error: any) => { replies.push({ status, ok, data, error }); },
    };
    await tryHandleSelfDailySessionRoutes(baseMinimal as unknown as RouteContext);
    expect(replies[0]?.status).toBe(200);
    expect(replies[0]?.data?.admitted).toBe(true);

    const msgReplies: SentReply[] = [];
    const minimalGet: Record<string, unknown> = {
      method: "GET",
      subpath: "/home/daily-session/messages",
      seg: ["home", "daily-session", "messages"],
      isOwner: true,
      deps: h.deps,
      res: { destroyed: false },
      req: { method: "GET", url: `${DEFAULT_PANEL_API_PREFIX}/home/daily-session/messages?sessionId=hs-flag-1&limit=10` },
      requireOwner: () => true,
      sendJson: (status: number, ok: boolean, data: unknown, error: any) => { msgReplies.push({ status, ok, data, error }); },
    };
    await tryHandleSelfDailySessionRoutes(minimalGet as unknown as RouteContext);
    expect(msgReplies[0]?.status).toBe(200);
    expect(msgReplies[0]?.data?.messages?.[0]?.text).toBe("极简");
  });
});
