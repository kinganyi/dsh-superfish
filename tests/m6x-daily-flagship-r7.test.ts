/**
 * m6x · p2-daily-flagship-r7 — 日常总控旗舰语义专项回归。
 *
 * 只用内存 `node:sqlite` + 假宿主 controller / 假 dispatcher / 假工作区注册表，不连接真实宿主、
 * 真实生产库或真实会话。覆盖：
 *  1. 既有旗舰宿主会话按“启用旗舰 + 本宿主根会话 + 非项目绑定 + 未归档/空白 + 最近活跃”发现，
 *     不再按标题「超级肥鱼 · 日常」排除；GET/open/messages/send 共用同一身份契约。
 *  2. 确需新建时按 DSH 0.4.1 真实 create 契约带 sessionId + agentPreset + (workspaceId XOR cwd)，
 *     先落账后 create，再以 rename 设标题；落账失败/读不回/宿主身份重映射落账失败/创建后不可读均不返回 200。
 *  3. 不同 requestId 并发 /open 单飞：只创建一次，每个调用方拿自己的 requestId 回执。
 *  4. 发送复用真实模型预检（dispatcher 优先，本地同等级预检降级）：模型不可用不调 prompt；
 *     只 accepted 不宣称可运行；runStage/runConfirmed 由 user/message.source.rpcId + turn/end 事件核实；
 *     终止错误映射进 /messages 不被吞掉。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryHandleSelfDailySessionRoutes } from "../src/host/routes/self-daily-session-routes.ts";
import type { PanelRouteDeps, RouteContext } from "../src/host/route-helpers.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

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
  streamId?: string | null;
  sessionKey?: string | null;
  closeReason?: string | null;
  cwd?: string | null;
  lastSeenAt?: string;
  openedAt?: string;
  hostArchived?: number;
  hostBlank?: number;
  isAnalyst?: number;
  onHost?: boolean;
  hostItemExtra?: Record<string, unknown>;
}

interface R7Options {
  noFlagshipBot?: boolean;
  dispatcher?: Record<string, any>;
  workspaceRegistry?: Record<string, any>;
  promptImpl?: (req: any, signal?: AbortSignal) => Promise<unknown> | unknown;
  createImpl?: (req: any, signal?: AbortSignal) => Promise<unknown> | unknown;
  createDoesNotMaterialize?: boolean;
  renameImpl?: (req: any) => Promise<unknown> | unknown;
  engineUpsertImpl?: (input: any, write: () => void) => unknown;
  omitEngineUpsert?: boolean;
  persistenceOpenThrows?: boolean;
  omitPersistence?: boolean;
  omitSessionQuery?: boolean;
  resolveAgentImpl?: (sessionId: string, signal?: AbortSignal) => Promise<unknown> | unknown;
}

const openDbs: DatabaseSync[] = [];
afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    try { db.close(); } catch { /* closed */ }
  }
});

function createR7Harness(options: R7Options = {}) {
  const sqlite = new DatabaseSync(":memory:");
  openDbs.push(sqlite);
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
      cwd TEXT,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'opening',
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
  sqlite.prepare(
    `INSERT INTO sf_bots (bot_id, name, status, is_flagship, kind, created_at) VALUES (?, ?, ?, ?, 'agent', ?)`,
  ).run("bot-flag", "超级肥鱼", "active", options.noFlagshipBot ? 0 : 1, "2026-12-31T07:00:00.000Z");
  sqlite.prepare(
    `INSERT INTO sf_bots (bot_id, name, status, is_flagship, kind, created_at) VALUES ('bot-other', '其他伙伴', 'active', 0, 'agent', ?)`,
  ).run("2026-12-31T07:00:01.000Z");

  const trace: string[] = [];
  const hostItems: Array<Record<string, unknown>> = [];
  const events = new Map<string, Array<Record<string, unknown>>>();
  const archivedIds: string[] = [];
  const persistedCreates: string[] = [];
  let clockMs = Date.parse("2026-12-31T10:00:00.000Z");
  const nextIso = () => {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  };
  let seqSeed = 1;

  function addSession(seed: SessionSeed): void {
    const openedAt = seed.openedAt ?? nextIso();
    const lastSeenAt = seed.lastSeenAt ?? openedAt;
    const status = seed.status ?? "active";
    sqlite.prepare(
      `INSERT INTO sf_sessions (
         session_uid, host, session_id, session_key, bot_id, project_id, stream_id, parent_session_uid, cwd, title,
         status, opened_at, last_seen_at, closed_at, close_reason, is_analyst, host_archived, host_blank
       ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      seed.uid,
      seed.host ?? "dsh",
      seed.hostId,
      seed.sessionKey ?? null,
      seed.botId,
      seed.projectId ?? null,
      seed.streamId ?? null,
      seed.cwd ?? null,
      seed.title === undefined ? "超级肥鱼 · 日常" : seed.title,
      status,
      openedAt,
      lastSeenAt,
      status === "closed" ? lastSeenAt : null,
      seed.closeReason ?? null,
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

  const createMaterialize = (req: any, raw: unknown): string => {
    if (options.createDoesNotMaterialize) return "";
    const rawRec = raw && typeof raw === "object" ? (raw as Record<string, any>) : null;
    const sid = typeof raw === "string"
      ? raw.trim()
      : String(rawRec?.sessionId ?? rawRec?.id ?? rawRec?.session?.sessionId ?? rawRec?.session?.id ?? req?.sessionId ?? "").trim();
    if (sid) {
      persistedCreates.push(sid);
      if (!hostItems.some((it) => it.sessionId === sid)) {
        hostItems.push({ sessionId: sid, updatedAt: Date.now(), running: false, blank: true });
      }
      if (!events.has(sid)) events.set(sid, []);
    }
    return sid;
  };

  const sessionController: Record<string, any> = {
    list: vi.fn(async () => {
      trace.push("controller.list");
      return { items: hostItems.map((it) => ({ ...it })) };
    }),
    state: vi.fn(async (req: { sessionId: string }) => {
      trace.push("controller.state");
      if (!hostItems.some((it) => it.sessionId === req.sessionId)) throw new Error(`session/not-found: ${req.sessionId}`);
      return { cursor: 0, active: true, running: false };
    }),
    prompt: vi.fn(async (req: any, signal?: AbortSignal) => {
      trace.push("controller.prompt");
      if (options.promptImpl) return options.promptImpl(req, signal);
      return { accepted: true };
    }),
    create: vi.fn(async (req: any, signal?: AbortSignal) => {
      trace.push("controller.create");
      const raw = options.createImpl ? await options.createImpl(req, signal) : { sessionId: req.sessionId, agentPreset: req.agentPreset };
      createMaterialize(req, raw);
      return raw ?? { sessionId: req.sessionId, agentPreset: req.agentPreset };
    }),
    rename: vi.fn(async (req: { sessionId: string; title: string }) => {
      trace.push("controller.rename");
      if (options.renameImpl) return options.renameImpl(req);
      return { title: req.title, seq: 1 };
    }),
  };
  if (options.resolveAgentImpl) {
    sessionController.resolveAgent = vi.fn(async (sessionId: string, signal?: AbortSignal) => {
      trace.push("controller.resolveAgent");
      return options.resolveAgentImpl!(sessionId, signal);
    });
  }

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
            read: vi.fn(async (offset = 0, length = log.length) => ({ events: log.slice(offset, offset + length) })),
            close: vi.fn(async () => {}),
          };
          (handle as any).mode = mode;
          return handle;
        }),
      };
  const sessionQuery = options.omitSessionQuery
    ? null
    : {
        observeSession: vi.fn(async (hostSessionId: string) => {
          trace.push("sessionQuery.observeSession");
          const log = (events.get(hostSessionId) ?? []).slice();
          const cursor = log.length > 0 ? Math.max(...log.map((e) => Number(e.seq) || 0)) : -1;
          return {
            cursor,
            events: log,
            data: {
              seq: cursor + 1,
              readEvents: async (from = 0, to = log.length) => log.filter((e) => Number(e.seq) >= from && Number(e.seq) < to),
            },
            [Symbol.dispose]: () => {},
          };
        }),
      };

  const writeSessionRow = (input: any): Record<string, unknown> => {
    const now = nextIso();
    const existing = sqlite.prepare("SELECT * FROM sf_sessions WHERE host = ? AND session_id = ?")
      .get(input.host ?? "dsh", input.sessionId) as Record<string, unknown> | undefined;
    // Match the real store's tri-state semantics: undefined keeps, explicit null clears.
    const projectId = input.projectId !== undefined ? (input.projectId ?? null) : (existing?.project_id ?? null);
    const streamId = input.streamId !== undefined ? (input.streamId ?? null) : (existing?.stream_id ?? null);
    const sessionKey = input.sessionKey !== undefined ? (input.sessionKey ?? null) : (existing?.session_key ?? null);
    if (existing) {
      sqlite.prepare(
        `UPDATE sf_sessions SET bot_id = ?, project_id = ?, stream_id = ?, session_key = ?,
           title = COALESCE(?, title), status = ?, cwd = COALESCE(?, cwd),
           last_seen_at = ?, closed_at = ?, close_reason = ? WHERE session_uid = ?`,
      ).run(
        input.botId ?? existing.bot_id ?? "bot-flag",
        projectId,
        streamId,
        sessionKey,
        input.title ?? null,
        input.status ?? "active",
        input.cwd ?? null,
        now,
        input.status === "closed" ? now : null,
        input.closeReason ?? null,
        String(existing.session_uid),
      );
    } else {
      sqlite.prepare(
        `INSERT INTO sf_sessions (
           session_uid, host, session_id, session_key, bot_id, project_id, stream_id, parent_session_uid, cwd, title, status,
           opened_at, last_seen_at, closed_at, close_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `ses_r7_${seqSeed++}`,
        input.host ?? "dsh",
        input.sessionId,
        sessionKey,
        input.botId ?? "bot-flag",
        projectId,
        streamId,
        input.cwd ?? null,
        input.title ?? null,
        input.status ?? "active",
        now,
        now,
        input.status === "closed" ? now : null,
        input.closeReason ?? null,
      );
    }
    return sqlite.prepare("SELECT * FROM sf_sessions WHERE host = ? AND session_id = ?")
      .get(input.host ?? "dsh", input.sessionId) as Record<string, unknown>;
  };

  const engine: Record<string, any> = {
    ...(options.omitEngineUpsert ? {} : {
      upsertSession: vi.fn((input: any) => {
        trace.push(`engine.upsertSession:${input.sessionId}`);
        const write = () => { writeSessionRow(input); };
        if (options.engineUpsertImpl) return options.engineUpsertImpl(input, write);
        write();
        return { ok: true, data: { sessionUid: `ses_r7_${input.sessionId}` }, effects: [] };
      }),
    }),
    listBots: vi.fn(() => ({
      ok: true,
      data: sqlite.prepare("SELECT * FROM sf_bots ORDER BY created_at ASC").all().map((r: any) => ({
        botId: String(r.bot_id),
        name: String(r.name),
        status: String(r.status),
        isFlagship: Number(r.is_flagship) === 1,
        kind: String(r.kind ?? "agent"),
      })),
    })),
  };

  const controlDb = {
    prepare(sql: string) { return sqlite.prepare(sql); },
    exec(sql: string) { return sqlite.exec(sql); },
    close() {},
  };

  const workspaceRegistry: Record<string, any> = options.workspaceRegistry ?? { archivedSessionIds: archivedIds };
  if (!("archivedSessionIds" in workspaceRegistry)) workspaceRegistry.archivedSessionIds = archivedIds;

  const ctx: Record<string, unknown> = {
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
    prefix: "/superfish/api",
    engine,
    ctx,
    controlDb,
    outbox: {} as never,
    ...(options.dispatcher ? { steeringDispatcher: options.dispatcher } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as unknown as PanelRouteDeps;

  async function invoke(
    subpath: string,
    opts: { method?: string; query?: Record<string, string | number>; body?: unknown } = {},
  ): Promise<{ reply: SentReply; trace: string[] }> {
    const method = opts.method ?? "GET";
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) sp.set(k, String(v));
    const traceBefore = trace.length;
    let reply: SentReply | null = null;
    const rctx: Record<string, unknown> = {
      method,
      subpath,
      seg: subpath.split("/").filter(Boolean),
      sp,
      isOwner: true,
      deps,
      engine: deps.engine,
      req: { method, url: `${deps.prefix}${subpath}`, body: opts.body },
      res: { destroyed: false },
      requireOwner: () => true,
      sendJson: (status: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
        reply = { status, ok, data, error };
      },
      readJsonBodyOrReply: async () => ({ body: (opts.body ?? {}) as Record<string, unknown>, rawText: JSON.stringify(opts.body ?? {}) }),
    };
    const handled = await tryHandleSelfDailySessionRoutes(rctx as unknown as RouteContext);
    expect(handled).toBe(true);
    return { reply: reply!, trace: trace.slice(traceBefore) };
  }

  return { sqlite, trace, hostItems, events, archivedIds, sessionController, engine, deps, addSession, invoke, persistedCreates };
}

function seedFlagship(h: ReturnType<typeof createR7Harness>, over: Partial<SessionSeed> = {}): void {
  h.addSession({
    uid: "ses_keep",
    hostId: "hs-keep",
    botId: "bot-flag",
    title: "我的总控对话",
    status: "active",
    lastSeenAt: "2026-12-31T09:00:00.000Z",
    ...over,
  });
}

describe("r7 · 目标发现与同一身份契约（标题不是身份）", () => {
  it("既有旗舰非「日常」标题会话被发现；GET/open/messages/send 全部复用同一 hostSessionId 与同一上下文", async () => {
    const h = createR7Harness();
    seedFlagship(h);
    h.events.set("hs-keep", [
      { type: "user/message", seq: 0, time: 1_700_000_000_000, data: { id: "u0", role: "user", content: [{ type: "text", text: "三天前的上下文" }], source: { kind: "user" } } },
    ]);

    const got = await h.invoke("/home/daily-session");
    expect(got.reply.status).toBe(200);
    expect(got.reply.data).toEqual({ session: { hostSessionId: "hs-keep", title: "我的总控对话", botId: "bot-flag" } });

    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-open-reuse-1" } });
    expect(opened.reply.status).toBe(200);
    expect(opened.reply.data).toMatchObject({
      reused: true, created: false, hostSessionId: "hs-keep", requestId: "r7-open-reuse-1",
      session: { hostSessionId: "hs-keep", title: "我的总控对话", botId: "bot-flag" },
    });
    expect(h.sessionController.create).not.toHaveBeenCalled();

    const messages = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-keep" } });
    expect(messages.reply.status).toBe(200);
    expect(messages.reply.data.sessionId).toBe("hs-keep");
    expect(messages.reply.data.messages[0]).toMatchObject({ role: "user", text: "三天前的上下文" });

    const sent = await h.invoke("/home/daily-session/send", {
      method: "POST",
      body: { sessionId: "hs-keep", text: "接着刚才的聊", requestId: "r7-send-reuse-1" },
    });
    expect(sent.reply.status).toBe(200);
    expect(sent.reply.data).toMatchObject({ admitted: true, sessionId: "hs-keep", requestId: "r7-send-reuse-1" });
    expect(h.sessionController.prompt).toHaveBeenCalledTimes(1);
    expect(h.sessionController.prompt.mock.calls[0][0]).toMatchObject({ sessionId: "hs-keep", mode: "queue" });
  });

  it("用户改名/空标题/null 标题都不影响发现；hostArchived/空白/关闭/项目绑定/岗位会话仍被排除", async () => {
    const h = createR7Harness();
    h.addSession({ uid: "renamed", hostId: "hs-renamed", botId: "bot-flag", title: "随手改的名字", status: "idle", lastSeenAt: "2026-12-31T12:00:00.000Z" });
    h.addSession({ uid: "blank", hostId: "hs-blank", botId: "bot-flag", title: "超级肥鱼 · 日常", hostBlank: 1, lastSeenAt: "2026-12-31T12:10:00.000Z" });
    h.addSession({ uid: "closed_reason", hostId: "hs-close-reason", botId: "bot-flag", closeReason: "session_disposed", lastSeenAt: "2026-12-31T12:11:00.000Z" });
    h.addSession({ uid: "stream", hostId: "hs-stream", botId: "bot-flag", streamId: "stream-x", lastSeenAt: "2026-12-31T12:12:00.000Z" });
    h.addSession({ uid: "project", hostId: "hs-project", botId: "bot-flag", projectId: "proj-x", lastSeenAt: "2026-12-31T12:13:00.000Z" });
    h.addSession({ uid: "arch", hostId: "hs-arch", botId: "bot-flag", hostArchived: 1, lastSeenAt: "2026-12-31T12:14:00.000Z" });
    h.addSession({ uid: "other", hostId: "hs-other-bot", botId: "bot-other", lastSeenAt: "2026-12-31T12:15:00.000Z" });

    const got = await h.invoke("/home/daily-session");
    expect(got.reply.status).toBe(200);
    expect(got.reply.data.session).toEqual({ hostSessionId: "hs-renamed", title: "随手改的名字", botId: "bot-flag" });
  });
});

// ── v2：消费证据只认真实 user/message（spliced/delivered 只是入队） ─────────────
describe("r7-v2 · 消费证据只认真实 user/message（spliced/delivered 仅入队）", () => {
  it("agent/inbox/spliced 带 rpcId 只算入队：runStage=unconfirmed；真实 user/message 出现后重放才升 consumed", async () => {
    const dispatcher = {
      promptSession: vi.fn(async () => ({
        ok: true as const, status: "queued", requestId: "r7v2-spliced-1", hostSessionId: "hs-keep", sessionSeq: 0,
      })),
    };
    const h = createR7Harness({ dispatcher });
    seedFlagship(h);
    h.events.set("hs-keep", [
      {
        type: "agent/inbox/spliced", seq: 1,
        data: {
          target: "next-turn", start: 0, inserted: [{
            id: "inbox-1", role: "user",
            content: [{ type: "text", text: "先入收件" }],
            source: { kind: "user", rpcId: "r7v2-spliced-1" },
          }],
        },
      },
    ]);
    const body = { sessionId: "hs-keep", text: "先入收件", requestId: "r7v2-spliced-1" };
    const first = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(first.reply.status).toBe(200);
    expect(first.reply.data).toMatchObject({ admitted: true, runStage: "unconfirmed", runConfirmed: false });

    // 只有真实 user/message 进入模型历史后，重放同 requestId 才升级为 consumed
    h.events.get("hs-keep")!.push({
      type: "user/message", seq: 2,
      data: {
        id: "u-spliced-1", role: "user",
        content: [{ type: "text", text: "先入收件" }],
        source: { kind: "user", rpcId: "r7v2-spliced-1" },
      },
    });
    const replay = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(replay.reply.status).toBe(200);
    expect(replay.reply.data).toMatchObject({ admitted: true, runStage: "consumed", runConfirmed: true, deduplicated: true });
    expect(dispatcher.promptSession).toHaveBeenCalledTimes(1);
    expect(h.sessionController.prompt).not.toHaveBeenCalled();
  });

  it("dispatcher status=delivered 且没有 user/message（即使有 spliced）仍是 unconfirmed；之后出现 user/message+turn/end 才 completed", async () => {
    const dispatcher = {
      promptSession: vi.fn(async () => ({
        ok: true as const, status: "delivered", requestId: "r7v2-delivered-1", hostSessionId: "hs-keep", sessionSeq: 0,
      })),
    };
    const h = createR7Harness({ dispatcher });
    seedFlagship(h);
    h.events.set("hs-keep", [
      {
        type: "agent/inbox/spliced", seq: 1,
        data: { target: "next-turn", start: 0, inserted: [{ id: "inbox-2", role: "user", content: [], source: { kind: "user", rpcId: "r7v2-delivered-1" } }] },
      },
    ]);
    const body = { sessionId: "hs-keep", text: "delivered 不算消费", requestId: "r7v2-delivered-1" };
    const first = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(first.reply.status).toBe(200);
    expect(first.reply.data).toMatchObject({ admitted: true, runStage: "unconfirmed", runConfirmed: false, deduplicated: false });

    h.events.get("hs-keep")!.push(
      {
        type: "user/message", seq: 2,
        data: { id: "u-delivered-1", role: "user", content: [{ type: "text", text: "delivered 不算消费" }], source: { kind: "user", rpcId: "r7v2-delivered-1" } },
      },
      { type: "turn/end", seq: 3, data: { turn: 1, reason: { kind: "completed" } } },
    );
    const replay = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(replay.reply.status).toBe(200);
    expect(replay.reply.data).toMatchObject({ admitted: true, runStage: "completed", runConfirmed: true, deduplicated: true });
    expect(dispatcher.promptSession).toHaveBeenCalledTimes(1);
  });
});

// ── v2：daily:flagship 持久非项目标记与空白新建可见 ─────────────────────────────
describe("r7-v2 · daily:flagship 持久非项目标记与空白新建", () => {
  it("open 落账写 session_key=daily:flagship 且显式 project/stream 空；host_blank=1 的带标记会话仍可发现/发送，普通空白会话仍被排除", async () => {
    const h = createR7Harness();
    // 更“新”的普通空白会话（无 daily 标记）不得被当作日常目标
    h.addSession({
      uid: "ordinary_blank", hostId: "hs-ordinary-blank", botId: "bot-flag",
      title: "超级肥鱼 · 日常", hostBlank: 1, lastSeenAt: "2099-01-01T00:00:00.000Z",
    });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7v2-marker-open-1" } });
    expect(opened.reply.status).toBe(200);
    const hostId = opened.reply.data.hostSessionId as string;

    const row = h.sqlite.prepare(
      "SELECT session_key, project_id, stream_id, bot_id, status, host_blank FROM sf_sessions WHERE session_id = ?",
    ).get(hostId) as Record<string, unknown>;
    expect(row.session_key).toBe("daily:flagship");
    expect(row.project_id).toBeNull();
    expect(row.stream_id).toBeNull();
    expect(row.bot_id).toBe("bot-flag");
    expect(row.status).toBe("active");

    // 模拟宿主空白镜像（SessionRuntime 后续 upsert 不带 sessionKey）：标记保留、host_blank=1
    h.sqlite.prepare("UPDATE sf_sessions SET host_blank = 1 WHERE session_id = ?").run(hostId);
    h.engine.upsertSession({ host: "dsh", sessionId: hostId, title: "宿主同步标题", status: "active", cwd: null });
    const row2 = h.sqlite.prepare(
      "SELECT session_key, host_blank, project_id FROM sf_sessions WHERE session_id = ?",
    ).get(hostId) as Record<string, unknown>;
    expect(row2.session_key).toBe("daily:flagship");
    expect(row2.host_blank).toBe(1);
    expect(row2.project_id).toBeNull();

    // 空白期仍按同一身份契约可发现、可发送
    const listed = await h.invoke("/home/daily-session");
    expect(listed.reply.status).toBe(200);
    expect(listed.reply.data.session.hostSessionId).toBe(hostId);
    expect(listed.reply.data.session.title).toBe("宿主同步标题");
    const sent = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: hostId, text: "空白期也能发", requestId: "r7v2-marker-send-1" },
    });
    expect(sent.reply.status).toBe(200);
    expect(sent.reply.data).toMatchObject({ admitted: true, sessionId: hostId });

    // 普通空白会话（无标记）仍不可读/不可发
    const bad = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-ordinary-blank" } });
    expect(bad.reply.status).toBe(403);
  });

  it("direct SQL 回退（engine.upsertSession 缺失）同样写 session_key=daily:flagship 与 project/stream 空，并可发现", async () => {
    const h = createR7Harness({ omitEngineUpsert: true });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7v2-direct-sql-1" } });
    expect(opened.reply.status).toBe(200);
    const hostId = opened.reply.data.hostSessionId as string;
    const row = h.sqlite.prepare(
      "SELECT session_key, project_id, stream_id, title, bot_id FROM sf_sessions WHERE session_id = ?",
    ).get(hostId) as Record<string, unknown>;
    expect(row.session_key).toBe("daily:flagship");
    expect(row.project_id).toBeNull();
    expect(row.stream_id).toBeNull();
    expect(row.title).toBe("超级肥鱼 · 日常");
    expect(row.bot_id).toBe("bot-flag");
    const listed = await h.invoke("/home/daily-session");
    expect(listed.reply.status).toBe(200);
    expect(listed.reply.data.session.hostSessionId).toBe(hostId);
  });
});

function r7Metrics(progress: number, totalLeaves: number, doneLeaves: number) {
  const slice = (leaves: number) => ({ fraction: totalLeaves > 0 ? leaves / totalLeaves : 0, leaves, titles: [] as string[] });
  const activeLeaves = Math.max(0, totalLeaves - doneLeaves);
  return {
    progress,
    status: doneLeaves === totalLeaves && totalLeaves > 0 ? ("done" as const) : progress > 0 ? ("active" as const) : ("pending" as const),
    totalLeaves,
    parts: {
      done: slice(doneLeaves),
      active: slice(activeLeaves),
      pending: slice(0),
      blocked: slice(0),
    },
  };
}

describe("r7-v2 · 真实 SQLite：sessionKey 持久化与非项目标记", () => {
  it("项目 root 下带 daily:flagship 标记的会话，经后续无 skipAutoMatch/无 sessionKey 的 upsert 仍 projectId=null；普通同 cwd 会话仍自动吸附；缺省 sessionKey 旧行为不变", () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-r7v2-sessions-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const project = storage.createProject({
        key: `r7v2-sessions-${Date.now()}`,
        name: "根项目",
        type: "code",
        rootPath: dir,
      });

      // 首次插入就带标记、且不传 skipAutoMatch：绝不按 cwd 吸附
      const freshMarked = storage.upsertSession({
        host: "dsh", sessionId: "hs-daily-marked-fresh", cwd: dir, title: "新建日常",
        sessionKey: "daily:flagship",
      });
      expect(freshMarked.projectId).toBeNull();

      // 已落账带标记会话：后续 SessionRuntime 式 upsert 不带 skipAutoMatch、不带 sessionKey，仍不得吸附
      const marked = storage.upsertSession({
        host: "dsh", sessionId: "hs-daily-marked-v2", cwd: dir, title: "日常",
        projectId: null, streamId: null, sessionKey: "daily:flagship", skipAutoMatch: true,
      });
      expect(marked.projectId).toBeNull();
      const afterSync = storage.upsertSession({ host: "dsh", sessionId: "hs-daily-marked-v2", cwd: dir, title: "宿主同步", status: "active" });
      expect(afterSync.projectId).toBeNull();
      expect(afterSync.streamId).toBeNull();
      const afterSync2 = storage.upsertSession({ host: "dsh", sessionId: "hs-daily-marked-v2", cwd: dir, status: "idle" });
      expect(afterSync2.projectId).toBeNull();

      // 普通会话（缺省 sessionKey、同 cwd）：旧行为不变，自动吸附项目
      const ordinary = storage.upsertSession({ host: "dsh", sessionId: "hs-ordinary-v2", cwd: dir, title: "普通会话" });
      expect(ordinary.projectId).toBe(project.projectId);

      // 显式传 null 才清除标记；清除后同一 cwd 的自动匹配恢复（undefined 才会保留原值）
      const cleared = storage.upsertSession({ host: "dsh", sessionId: "hs-daily-marked-v2", cwd: dir, sessionKey: null });
      expect(cleared.projectId).toBe(project.projectId);
    } finally {
      try { storage?.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("r7-v2 · 真实 SQLite：时间线写入同步项目 updated_at", () => {
  it("项目会话 upsertTimelineLink 更新所属项目 updated_at；无项目普通会话不写任何项目时间", async () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-r7v2-timeline-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const project = storage.createProject({
        key: `r7v2-timeline-${Date.now()}`,
        name: "时间线项目",
        type: "code",
        rootPath: dir,
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      const boundSession = storage.upsertSession({ host: "dsh", sessionId: "hs-bound-v2", cwd: dir, title: "绑定项目" });
      expect(boundSession.projectId).toBe(project.projectId);

      const before = storage.getProjectDetail(project.key)!.project.updatedAt;
      storage.upsertTimelineLink({
        dshSessionId: "hs-bound-v2",
        dshTreeId: "tree-bound-1",
        treeTitle: "进度树",
        treeUpdatedAt: "2027-01-01T00:00:00.000Z",
        metrics: r7Metrics(0.5, 2, 1),
      });
      const after = storage.getProjectDetail(project.key)!.project.updatedAt;
      expect(after > before).toBe(true);

      // 普通无项目会话：写时间线不触碰任何项目 updated_at
      const unbound = storage.upsertSession({ host: "dsh", sessionId: "hs-unbound-v2", title: "无项目会话" });
      expect(unbound.projectId).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 5));
      storage.upsertTimelineLink({
        dshSessionId: "hs-unbound-v2",
        dshTreeId: "tree-unbound-1",
        treeTitle: "独立树",
        metrics: r7Metrics(1, 1, 1),
      });
      const afterUnbound = storage.getProjectDetail(project.key)!.project.updatedAt;
      expect(afterUnbound).toBe(after);
    } finally {
      try { storage?.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("r7 · 新建身份/落账/可读可发核实", () => {
  it("带完整真实身份创建：sessionId + agentPreset + workspaceId（与 cwd 互斥），先落账后 create，rename 设标题", async () => {
    const dispatcher = {
      validateGeneralAgentPreset: vi.fn(async (raw?: string | null) => {
        if (raw === "super-agent-pm") return { ok: true as const, presetId: "super-agent-pm" };
        return { ok: false as const, code: "INVALID_AGENT_PRESET", message: "no", availablePresets: ["super-agent-pm", "standard"] };
      }),
    };
    const workspaceRegistry = {
      archivedSessionIds: [] as string[],
      list: vi.fn(() => [{ id: "ws-1", defaultEnvironmentId: "env-1", sessionIds: ["hs-old"] }]),
      environments: { mainDirectory: vi.fn(() => "C:\\workspace\\flagship") },
      resolveByPath: vi.fn(async (path: string) => (path === "C:\\workspace\\flagship" ? { id: "ws-1" } : undefined)),
    };
    const h = createR7Harness({ dispatcher, workspaceRegistry });
    // 旧旗舰会话（已关闭）：只用来继承 cwd/位置，不是可用目标
    h.addSession({ uid: "old", hostId: "hs-old", botId: "bot-flag", status: "closed", cwd: "C:\\workspace\\flagship", title: "旧旗舰", lastSeenAt: "2026-12-31T08:00:00.000Z" });

    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-create-identity-1" } });
    expect(opened.reply.status).toBe(200);
    expect(opened.reply.data).toMatchObject({ reused: false, created: true, requestId: "r7-create-identity-1" });
    const hostId = opened.reply.data.hostSessionId as string;
    expect(hostId.startsWith("session-")).toBe(true);

    expect(h.sessionController.create).toHaveBeenCalledTimes(1);
    const createArg = h.sessionController.create.mock.calls[0][0];
    expect(createArg.sessionId).toBe(hostId);
    expect(createArg.agentPreset).toBe("super-agent-pm");
    expect(createArg.workspaceId).toBe("ws-1");
    expect(createArg.cwd).toBeUndefined();
    expect(createArg.title).toBeUndefined();
    expect(h.sessionController.rename).toHaveBeenCalledWith({ sessionId: hostId, title: "超级肥鱼 · 日常" });

    // 先落账（engine.upsertSession）后 create；随后做可读核实（persistence.open 读）
    const upsertIdx = opened.trace.findIndex((t) => t.startsWith("engine.upsertSession:"));
    const createIdx = opened.trace.indexOf("controller.create");
    const readIdx = opened.trace.lastIndexOf("persistence.open");
    expect(upsertIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeGreaterThan(upsertIdx);
    expect(readIdx).toBeGreaterThan(createIdx);

    const row = h.sqlite.prepare("SELECT bot_id, title, project_id, stream_id, parent_session_uid, cwd, status FROM sf_sessions WHERE session_id = ?").get(hostId) as Record<string, unknown>;
    expect(row.bot_id).toBe("bot-flag");
    expect(row.title).toBe("超级肥鱼 · 日常");
    expect(row.project_id).toBeNull();
    expect(row.stream_id).toBeNull();
    expect(row.parent_session_uid).toBeNull();
    expect(row.cwd).toBe("C:\\workspace\\flagship");
    expect(row.status).toBe("active");

    // 新建后立即按同一契约可发现
    const listed = await h.invoke("/home/daily-session");
    expect(listed.reply.data.session.hostSessionId).toBe(hostId);
  });

  it("无注册工作区但最近旗舰 cwd 存在时，create 带 cwd（不带 workspaceId）", async () => {
    const cwd = process.cwd();
    const workspaceRegistry = { archivedSessionIds: [] as string[], resolveByPath: vi.fn(async () => undefined) };
    const h = createR7Harness({ workspaceRegistry });
    h.addSession({ uid: "old_cwd", hostId: "hs-old-cwd", botId: "bot-flag", status: "closed", cwd, title: "旧", lastSeenAt: "2026-12-31T08:00:00.000Z" });

    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-create-cwd-1" } });
    expect(opened.reply.status).toBe(200);
    const createArg = h.sessionController.create.mock.calls[0][0];
    expect(createArg.cwd).toBe(cwd);
    expect(createArg.workspaceId).toBeUndefined();
    expect(createArg.agentPreset).toBe("standard");
  });

  it("落账失败（engine.upsertSession ok:false）→ 503 DAILY_SESSION_PERSIST_FAILED，绝不调用 create", async () => {
    const h = createR7Harness({ engineUpsertImpl: () => ({ ok: false, code: "DB_DOWN", message: "down" }) });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-persist-fail-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.ok).toBe(false);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_PERSIST_FAILED");
    expect(opened.reply.data).toBeNull();
    expect(h.sessionController.create).not.toHaveBeenCalled();
    expect(h.hostItems.some((it) => String(it.sessionId).startsWith("session-"))).toBe(false);
  });

  it("engine 假成功但未真正落库（读不回身份契约）→ 503，绝不调用 create", async () => {
    const h = createR7Harness({ engineUpsertImpl: () => ({ ok: true, data: {}, effects: [] }) });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-persist-unreadable-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_PERSIST_FAILED");
    expect(h.sessionController.create).not.toHaveBeenCalled();
  });

  it("宿主返回不同 sessionId 且真实 id 落账失败 → 503 不返回 200 假成功", async () => {
    let calls = 0;
    const h = createR7Harness({
      createImpl: async () => ({ sessionId: "session-remapped-real" }),
      engineUpsertImpl: (_input, write) => {
        calls += 1;
        if (calls === 1) { write(); return { ok: true, data: {}, effects: [] }; }
        return { ok: false, code: "DB_DOWN", message: "down" };
      },
    });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-remap-persist-fail-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.ok).toBe(false);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_PERSIST_FAILED");
    expect(opened.reply.error?.message ?? "").toContain("宿主会话已创建");
    expect(opened.reply.data).toBeNull();
    expect(h.sessionController.create).toHaveBeenCalledTimes(1);
  });

  it("创建后不可读（持久化打开失败且无查询兜底）→ 503 DAILY_SESSION_OPEN_UNVERIFIED，不返回成功", async () => {
    const h = createR7Harness({ persistenceOpenThrows: true, omitSessionQuery: true });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-unreadable-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.ok).toBe(false);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_OPEN_UNVERIFIED");
    expect(opened.reply.data).toBeNull();
    expect(h.sessionController.create).toHaveBeenCalledTimes(1);
  });

  it("创建后宿主列表/状态都核实不到 → 503 DAILY_SESSION_OPEN_UNVERIFIED，不返回成功", async () => {
    const h = createR7Harness({ createDoesNotMaterialize: true });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-invisible-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.ok).toBe(false);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_OPEN_UNVERIFIED");
    expect(opened.reply.data).toBeNull();
  });

  it("宿主无任何可用 Agent 预设时诚实失败，不创建不带预设的会话", async () => {
    const dispatcher = {
      validateGeneralAgentPreset: vi.fn(async () => ({
        ok: false as const, code: "INVALID_AGENT_PRESET", message: "none", availablePresets: [] as string[],
      })),
    };
    const h = createR7Harness({ dispatcher });
    const opened = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-no-preset-1" } });
    expect(opened.reply.status).toBe(503);
    expect(opened.reply.error?.code).toBe("DAILY_SESSION_NO_AGENT_PRESET");
    expect(h.sessionController.create).not.toHaveBeenCalled();
  });
});

describe("r7 · /open 并发单飞（不同 requestId）", () => {
  it("两个不同 requestId 并发且无会话时只 create 一次，各自拿到同一 hostSessionId 与自己的 requestId", async () => {
    let release!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => { release = resolve; });
    let createCalls = 0;
    const h = createR7Harness({
      createImpl: async (req) => {
        createCalls += 1;
        await gate;
        return { sessionId: req.sessionId, agentPreset: req.agentPreset };
      },
    });

    const p1 = h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-singleflight-a" } });
    const p2 = h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-singleflight-b" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(createCalls).toBe(1);
    release({});
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.reply.status).toBe(200);
    expect(r2.reply.status).toBe(200);
    expect(r1.reply.data.requestId).toBe("r7-singleflight-a");
    expect(r2.reply.data.requestId).toBe("r7-singleflight-b");
    expect(r1.reply.data.hostSessionId).toBe(r2.reply.data.hostSessionId);
    expect(createCalls).toBe(1);
    expect(h.sessionController.create).toHaveBeenCalledTimes(1);
    expect(r1.reply.data.session.hostSessionId).toBe(r1.reply.data.hostSessionId);
    expect(r2.reply.data.session.hostSessionId).toBe(r2.reply.data.hostSessionId);

    // 完成后第三个不同 requestId 只复用，不再创建
    const r3 = await h.invoke("/home/daily-session/open", { method: "POST", body: { requestId: "r7-singleflight-c" } });
    expect(r3.reply.status).toBe(200);
    expect(r3.reply.data).toMatchObject({ reused: true, created: false, requestId: "r7-singleflight-c" });
    expect(r3.reply.data.hostSessionId).toBe(r1.reply.data.hostSessionId);
    expect(createCalls).toBe(1);
  });
});

describe("r7 · 发送预检与运行确认", () => {
  it("dispatcher 模型预检不可用 → 503、不调用任何 prompt、不返回 admitted", async () => {
    const dispatcher = {
      promptSession: vi.fn(async () => ({
        ok: false as const, status: "unavailable", code: "MODEL_UNAVAILABLE", reason: "目标会话所选模型不可用：p/m；消息未入队",
      })),
    };
    const h = createR7Harness({ dispatcher });
    seedFlagship(h);
    const res = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "hi", requestId: "r7-preflight-unavailable-1" },
    });
    expect(res.reply.status).toBe(503);
    expect(res.reply.ok).toBe(false);
    expect(res.reply.error?.code).toBe("MODEL_UNAVAILABLE");
    expect(res.reply.error?.message ?? "").toContain("模型不可用");
    expect(res.reply.data).toBeNull();
    expect(dispatcher.promptSession).toHaveBeenCalledTimes(1);
    expect(h.sessionController.prompt).not.toHaveBeenCalled();
  });

  it("无 dispatcher 时本地同等级预检：resolveAgent 模型为空 → 503 NO_MODEL、不调用 prompt", async () => {
    const h = createR7Harness({
      resolveAgentImpl: async () => ({ agent: { model: { current: () => null }, session: { seq: 0 } } }),
    });
    seedFlagship(h);
    const res = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "hi", requestId: "r7-local-preflight-nomodel-1" },
    });
    expect(res.reply.status).toBe(503);
    expect(res.reply.error?.code).toBe("NO_MODEL");
    expect(res.reply.data).toBeNull();
    expect(h.sessionController.resolveAgent).toHaveBeenCalledTimes(1);
    expect(h.sessionController.prompt).not.toHaveBeenCalled();
  });

  it("只有 prompt accepted、事件里没有任何消费证据 → 200 但 runStage=unconfirmed、runConfirmed=false（不宣称可运行）", async () => {
    const dispatcher = {
      promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-unconfirmed-1", hostSessionId: "hs-keep", sessionSeq: 0 })),
    };
    const h = createR7Harness({ dispatcher });
    seedFlagship(h);
    h.events.set("hs-keep", [
      { type: "user/message", seq: 0, data: { id: "old", role: "user", content: [{ type: "text", text: "旧消息" }], source: { kind: "user" } } },
    ]);
    const res = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "新消息", requestId: "r7-unconfirmed-1" },
    });
    expect(res.reply.status).toBe(200);
    expect(res.reply.data).toMatchObject({
      admitted: true,
      sessionId: "hs-keep",
      requestId: "r7-unconfirmed-1",
      message: "已送入超级肥鱼会话",
      runStage: "unconfirmed",
      runConfirmed: false,
    });
    expect(dispatcher.promptSession).toHaveBeenCalledWith({
      hostSessionId: "hs-keep", text: "新消息", mode: "queue", requestId: "r7-unconfirmed-1",
    });
    expect(h.sessionController.prompt).not.toHaveBeenCalled();
  });

  it("本地降级路径同样不把 accepted 当可运行：无事件证据时 runStage=unconfirmed", async () => {
    const h = createR7Harness();
    seedFlagship(h);
    const res = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "本地路径", requestId: "r7-local-unconfirmed-1" },
    });
    expect(res.reply.status).toBe(200);
    expect(res.reply.data).toMatchObject({ admitted: true, runStage: "unconfirmed", runConfirmed: false });
  });

  it("事件出现 user/message.source.rpcId=requestId → consumed；turn/end error → error+code/message；completed → completed", async () => {
    // consumed
    const consumed = createR7Harness({
      dispatcher: { promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-consumed-1", hostSessionId: "hs-keep", sessionSeq: 0 })) },
    });
    seedFlagship(consumed);
    consumed.events.set("hs-keep", [
      { type: "user/message", seq: 1, time: 1_700_000_000_000, data: { id: "u1", role: "user", content: [{ type: "text", text: "开跑了" }], source: { kind: "user", rpcId: "r7-consumed-1" } } },
    ]);
    const rConsumed = await consumed.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "开跑了", requestId: "r7-consumed-1" },
    });
    expect(rConsumed.reply.status).toBe(200);
    expect(rConsumed.reply.data).toMatchObject({ admitted: true, runStage: "consumed", runConfirmed: true });

    // error：user/message 之后 turn/end error
    const errored = createR7Harness({
      dispatcher: { promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-error-1", hostSessionId: "hs-keep", sessionSeq: 0 })) },
    });
    seedFlagship(errored);
    errored.events.set("hs-keep", [
      { type: "user/message", seq: 1, data: { id: "u2", role: "user", content: [{ type: "text", text: "会失败" }], source: { kind: "user", rpcId: "r7-error-1" } } },
      { type: "turn/end", seq: 2, time: 1_700_000_000_001, data: { turn: 1, reason: { kind: "error", error: { code: "UNKNOWN_MODEL", message: "model route missing" } } } },
    ]);
    const rError = await errored.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "会失败", requestId: "r7-error-1" },
    });
    expect(rError.reply.status).toBe(200);
    expect(rError.reply.data).toMatchObject({
      admitted: true, runStage: "error", runConfirmed: true, runCode: "UNKNOWN_MODEL", runMessage: "model route missing",
    });

    // completed
    const completed = createR7Harness({
      dispatcher: { promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-completed-1", hostSessionId: "hs-keep", sessionSeq: 0 })) },
    });
    seedFlagship(completed);
    completed.events.set("hs-keep", [
      { type: "user/message", seq: 1, data: { id: "u3", role: "user", content: [{ type: "text", text: "正常完成" }], source: { kind: "user", rpcId: "r7-completed-1" } } },
      { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const rCompleted = await completed.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "正常完成", requestId: "r7-completed-1" },
    });
    expect(rCompleted.reply.status).toBe(200);
    expect(rCompleted.reply.data).toMatchObject({ admitted: true, runStage: "completed", runConfirmed: true });
  });

  it("没有 rpcId 证据的 turn/end error 不被错误归因给本次发送（仍为 unconfirmed）", async () => {
    const h = createR7Harness({
      dispatcher: { promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-unattributed-1", hostSessionId: "hs-keep", sessionSeq: 0 })) },
    });
    seedFlagship(h);
    h.events.set("hs-keep", [
      { type: "turn/start", seq: 1, data: { turn: 1 } },
      { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "error", error: { code: "TURN_ERROR", message: "someone else's turn" } } } },
    ]);
    const res = await h.invoke("/home/daily-session/send", {
      method: "POST", body: { sessionId: "hs-keep", text: "不是我的回合", requestId: "r7-unattributed-1" },
    });
    expect(res.reply.status).toBe(200);
    expect(res.reply.data).toMatchObject({ runStage: "unconfirmed", runConfirmed: false });
  });

  it("同 requestId 重放未确认回执时，按最新宿主事件升级为 completed 且不二次 prompt", async () => {
    const dispatcher = {
      promptSession: vi.fn(async () => ({ ok: true as const, status: "queued", requestId: "r7-replay-upgrade-1", hostSessionId: "hs-keep", sessionSeq: 0 })),
    };
    const h = createR7Harness({ dispatcher });
    seedFlagship(h);
    const body = { sessionId: "hs-keep", text: "稍后确认", requestId: "r7-replay-upgrade-1" };
    const first = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(first.reply.status).toBe(200);
    expect(first.reply.data).toMatchObject({ runStage: "unconfirmed", runConfirmed: false, deduplicated: false });

    h.events.set("hs-keep", [
      { type: "user/message", seq: 1, data: { id: "u9", role: "user", content: [{ type: "text", text: "稍后确认" }], source: { kind: "user", rpcId: "r7-replay-upgrade-1" } } },
      { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const replay = await h.invoke("/home/daily-session/send", { method: "POST", body });
    expect(replay.reply.status).toBe(200);
    expect(replay.reply.data).toMatchObject({ admitted: true, runStage: "completed", runConfirmed: true, deduplicated: true });
    expect(dispatcher.promptSession).toHaveBeenCalledTimes(1);
    expect(h.sessionController.prompt).not.toHaveBeenCalled();
  });

  it("事件映射不吞终止错误：/messages 输出 role=error + code + 原因；user 消息带 requestId；completed 不产生 error", async () => {
    const h = createR7Harness();
    seedFlagship(h);
    h.events.set("hs-keep", [
      { type: "user/message", seq: 1, time: 1_700_000_000_000, data: { id: "u1", role: "user", content: [{ type: "text", text: "第一句" }], source: { kind: "user", rpcId: "rpc-1" } } },
      { type: "turn/end", seq: 2, time: 1_700_000_000_001, data: { turn: 1, reason: { kind: "error", error: { code: "UNKNOWN_MODEL", message: "provider route missing" } } } },
      { type: "user/message", seq: 3, time: 1_700_000_000_002, data: { id: "u2", role: "user", content: [{ type: "text", text: "第二句" }], source: { kind: "user", rpcId: "rpc-2" } } },
      { type: "assistant/message", seq: 4, data: { message: { id: "a2", role: "assistant", content: [{ type: "text", text: "正常回复" }] } } },
      { type: "turn/end", seq: 5, data: { turn: 2, reason: { kind: "completed" } } },
    ]);
    const res = await h.invoke("/home/daily-session/messages", { query: { sessionId: "hs-keep" } });
    expect(res.reply.status).toBe(200);
    const msgs = res.reply.data.messages as Array<Record<string, unknown>>;
    expect(msgs.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(msgs.map((m) => m.role)).toEqual(["user", "error", "user", "assistant"]);
    expect(msgs[0]).toMatchObject({ requestId: "rpc-1" });
    expect(msgs[1]).toMatchObject({ role: "error", code: "UNKNOWN_MODEL" });
    expect(String(msgs[1]!.text)).toContain("UNKNOWN_MODEL");
    expect(String(msgs[1]!.text)).toContain("provider route missing");
    expect(msgs[2]).toMatchObject({ requestId: "rpc-2" });
    // completed 的 turn/end 不生成 error 气泡（只有 4 条消息）
    expect(msgs.some((m) => m.role === "error" && m.code === "TURN_COMPLETED")).toBe(false);
  });
});
