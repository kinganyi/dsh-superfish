/**
 * Agent Link repair tests (`tests/agent-link-bind-self.test.ts`).
 *
 * Covers three repairs in one synthetic-only suite (temporary SQLite copies, fake drivers,
 * no real app/account/session/network access):
 *  1. `POST /agent-links/bind` with `mode: "self"` is an unbind: a numeric `expectedGeneration`
 *     is mandatory, the `unbind` port is used, and the reply is 200 `{ binding: null }` (never a
 *     false 409 after a committed unbind).
 *  2. `store.wouldLoop` resolves the production dual namespace (`sf_sessions.session_id` versus
 *     `session_uid`) while keeping the legacy same-string degradation for rows without a mapping.
 *  3. Deeply nested JSON raw bodies are rejected with 400 instead of a stack-overflow 500, while
 *     shallow duplicate keys keep their 400 `AGENT_LINK_DUPLICATE_FIELD` reply.
 */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkCheck,
  LinkDiscovery,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { AgentLinkStore } from "../src/storage/agent-link-store.ts";
import { AgentLinkService, type AgentLinkBindExistingInput } from "../src/app/orchestration/agent-link-service.ts";
import { panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";
import {
  tryHandleAgentLinkRoutes,
  type AgentLinkRoutePorts,
} from "../src/host/routes/agent-link-routes.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import {
  createDshLinkDriver,
  type DshLinkSessionControllerLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import type { SessionView } from "../src/domain/projects.ts";

const TS = "2026-12-28T00:00:00.000Z";
const WORKSPACE = String.raw`D:\synthetic-work\demo`;
const OWNER_ATTRIBUTION = panelAttribution(true, "owner");
const SCOPE: LinkScope = { app: "dsh", deviceId: "local", profileId: "profile-1", workspace: WORKSPACE };
const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const SEED_BOT_ID = "bot-seed-synthetic";

let root = "";
let seedPath = "";
let dbSeq = 0;
let workspaceSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-bind-self-"));
  seedPath = join(root, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    const migrated = ensureMigrations(seed, "control");
    if (migrated.version !== 83 || migrated.applied !== 83) {
      throw new Error(`unexpected control migration result: ${JSON.stringify(migrated)}`);
    }
    if (Number(seed.prepare("PRAGMA user_version").get()?.user_version) !== 83) {
      throw new Error("control user_version did not reach 83");
    }
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-bind-self-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Synthetic SQLite helpers                                                                  */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function seedSyntheticBot(db: SqlDatabase): void {
  db.prepare(
    `INSERT OR IGNORE INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES (?,?,?,?,?)`,
  ).run(SEED_BOT_ID, "Synthetic Bot", "org", "synthetic-org", TS);
}

/**
 * Minimal valid `sf_sessions` row derived from the live table shape: NOT NULL columns without a
 * default are filled with synthetic values, while the two identity columns stay deliberately
 * different strings (business session_uid versus host session_id).
 */
function seedDshSession(db: SqlDatabase, sessionUid: string, hostSessionId: string, host = "dsh"): void {
  seedSyntheticBot(db);
  const columns = db.prepare("PRAGMA table_info('sf_sessions')").all();
  const provided = new Map<string, unknown>([
    ["session_uid", sessionUid],
    ["host", host],
    ["session_id", hostSessionId],
    ["bot_id", SEED_BOT_ID],
  ]);
  const names: string[] = [];
  const values: unknown[] = [];
  for (const column of columns) {
    const name = String(column.name);
    if (provided.has(name)) {
      names.push(name);
      values.push(provided.get(name));
      continue;
    }
    const notNull = Number(column.notnull) === 1;
    const hasDefault = column.dflt_value !== null && column.dflt_value !== undefined;
    if (notNull && !hasDefault) {
      names.push(name);
      values.push(name === "opened_at" ? TS : `synthetic-${name}`);
    }
  }
  db.prepare(`INSERT INTO sf_sessions (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...values);
}

/* ----------------------------------------------------------------------------------------- */
/* Route-level synthetic context (same shape as tests/agent-link-routes.test.ts)             */
/* ----------------------------------------------------------------------------------------- */

interface Reply {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

interface InvokeOptions {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly rawText?: string;
  readonly isOwner?: boolean;
}

/**
 * Drive the real route handler with a synthetic RouteContext. When `rawText` is given it is parsed
 * exactly like the host body reader (JSON.parse, object-only) and the original text is handed to
 * the route so the duplicate-key/depth scanner runs on the real wire bytes.
 */
async function invokeRoute(options: InvokeOptions, ports?: AgentLinkRoutePorts) {
  const isOwner = options.isOwner ?? true;
  const queryIndex = options.path.indexOf("?");
  const subpath = queryIndex >= 0 ? options.path.slice(0, queryIndex) : options.path;
  const sp = new URLSearchParams(queryIndex >= 0 ? options.path.slice(queryIndex + 1) : "");
  const replies: Reply[] = [];
  const calls: string[] = [];
  const rctx = {
    method: options.method,
    subpath,
    seg: subpath.split("/").filter((part) => part.length > 0),
    sp,
    isOwner,
    readJsonBodyOrReply: async () => {
      calls.push("readJsonBodyOrReply");
      if (options.rawText !== undefined) {
        try {
          const parsed = JSON.parse(options.rawText) as unknown;
          if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            replies.push({
              status: 400,
              ok: false,
              data: null,
              error: { code: "INVALID_JSON", message: "JSON body must be an object" },
            });
            return null;
          }
          return { body: parsed as Record<string, unknown>, rawText: options.rawText };
        } catch {
          replies.push({
            status: 400,
            ok: false,
            data: null,
            error: { code: "INVALID_JSON", message: "Malformed JSON payload" },
          });
          return null;
        }
      }
      const body = options.body ?? {};
      return { body, rawText: JSON.stringify(body) };
    },
    sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
      calls.push(`sendJson:${status}`);
      replies.push({ status, ok, data, error });
    },
    requireOwner: () => {
      if (!isOwner) {
        replies.push({
          status: 403,
          ok: false,
          data: null,
          error: { code: "OWNER_REQUIRED", message: "Owner is required" },
        });
        return false;
      }
      return true;
    },
    panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
      panelAttribution(owner, actorId, delegationRef),
  } as unknown as RouteContext;
  const handled = await tryHandleAgentLinkRoutes(rctx, ports);
  return { handled, replies, calls, reply: replies[replies.length - 1] as Reply | undefined };
}

const BINDING_FIXTURE: LinkBinding = {
  app: "dsh",
  deviceId: "local",
  profileId: "profile-1",
  workspace: WORKSPACE,
  sessionUid: "sess-1",
  generation: 2,
  title: "合成目标",
  nativeId: "native-1",
  tier: "sidebar",
  mode: "command",
  keepContext: true,
  status: "ready",
};

function bindPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionUid: "sess-1",
    expectedGeneration: 2,
    deviceId: "local",
    app: "dsh",
    profileId: "profile-1",
    workspace: WORKSPACE,
    nativeId: "native-1",
    title: "合成目标",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    ...overrides,
  };
}

function makeSpyPorts(overrides: Partial<AgentLinkRoutePorts> = {}) {
  return {
    catalog: vi.fn(async () => ({ devices: [], entries: [], directReady: false, commandReady: false })),
    probe: vi.fn(async () => ({ devices: [], entries: [], directReady: false, commandReady: false })),
    binding: vi.fn(async () => ({ binding: BINDING_FIXTURE as LinkBinding | null })),
    targets: vi.fn(async () => ({ targets: [], complete: true })),
    bind: vi.fn(async () => ({ binding: BINDING_FIXTURE })),
    unbind: vi.fn(async () => ({ binding: null as LinkBinding | null })),
    clear: vi.fn(async () => ({ binding: BINDING_FIXTURE as LinkBinding | null })),
    observe: vi.fn(async () => ({ turns: [] })),
    ...overrides,
  };
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Route-level mode:self behavior                                                         */
/* ----------------------------------------------------------------------------------------- */

describe("POST /agent-links/bind mode:self 路由层", () => {
  it("将 mode:self 作为解绑：仅需 sessionUid 与数值 expectedGeneration，返回 200 {binding:null} 且保持端口 this 绑定", async () => {
    let receiver: unknown = null;
    const ports = makeSpyPorts({
      unbind: vi.fn(async function (this: unknown) {
        receiver = this;
        return { binding: null };
      }),
    });
    const result = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "self" } },
      ports,
    );
    expect(result.handled).toBe(true);
    expect(result.replies).toHaveLength(1);
    expect(result.reply).toMatchObject({ status: 200, ok: true, data: { binding: null }, error: null });
    expect(receiver).toBe(ports);
    expect(ports.unbind).toHaveBeenCalledTimes(1);
    expect(ports.unbind).toHaveBeenCalledWith({ sessionUid: "sess-1", expectedGeneration: 2 }, OWNER_ATTRIBUTION);
    expect(ports.bind).not.toHaveBeenCalled();
  });

  it("self 模式下白名单内的目标字段被忽略且不转发给 unbind；未知字段仍 400", async () => {
    const ports = makeSpyPorts();
    const result = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: bindPayload({ expectedGeneration: 5, mode: "self" }) },
      ports,
    );
    expect(result.reply?.status).toBe(200);
    expect(result.reply?.data).toEqual({ binding: null });
    expect(ports.unbind).toHaveBeenCalledTimes(1);
    expect(ports.unbind).toHaveBeenCalledWith({ sessionUid: "sess-1", expectedGeneration: 5 }, OWNER_ATTRIBUTION);
    expect(ports.bind).not.toHaveBeenCalled();

    const unknownPorts = makeSpyPorts();
    const unknown = await invokeRoute(
      {
        method: "POST",
        path: "/agent-links/bind",
        body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "self", unexpected: true },
      },
      unknownPorts,
    );
    expect(unknown.reply?.status).toBe(400);
    expect(unknown.reply?.error?.code).toBe("AGENT_LINK_UNKNOWN_FIELD");
    expect(unknownPorts.unbind).not.toHaveBeenCalled();
    expect(unknownPorts.bind).not.toHaveBeenCalled();
  });

  it("非法/缺失 expectedGeneration 在任何 unbind 调用前返回 400", async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { sessionUid: "sess-1", mode: "self" },
      { sessionUid: "sess-1", expectedGeneration: null, mode: "self" },
      { sessionUid: "sess-1", expectedGeneration: -1, mode: "self" },
      { sessionUid: "sess-1", expectedGeneration: "2", mode: "self" },
      { sessionUid: "sess-1", expectedGeneration: 1.5, mode: "self" },
      { sessionUid: "sess-1", expectedGeneration: Number.MAX_SAFE_INTEGER + 1, mode: "self" },
      { sessionUid: 42, expectedGeneration: 2, mode: "self" },
      { expectedGeneration: 2, mode: "self" },
      { sessionUid: "bad uid", expectedGeneration: 2, mode: "self" },
    ];
    for (const body of invalidBodies) {
      const label = JSON.stringify(body);
      const ports = makeSpyPorts();
      const result = await invokeRoute({ method: "POST", path: "/agent-links/bind", body }, ports);
      expect(result.reply?.status, label).toBe(400);
      expect(result.reply?.error?.code, label).toBe("AGENT_LINK_INVALID_INPUT");
      expect(ports.unbind, label).not.toHaveBeenCalled();
      expect(ports.bind, label).not.toHaveBeenCalled();
    }
  });

  it("self 模式仍要求 bind 端口在位；unbind 端口缺失时 503 且不调用 bind", async () => {
    const bindOnly = makeSpyPorts();
    (bindOnly as Record<string, unknown>).unbind = undefined;
    const missingUnbind = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "self" } },
      bindOnly,
    );
    expect(missingUnbind.reply?.status).toBe(503);
    expect(missingUnbind.reply?.error?.code).toBe("AGENT_LINK_UNAVAILABLE");
    expect(bindOnly.bind).not.toHaveBeenCalled();

    const unbindOnly = makeSpyPorts();
    (unbindOnly as Record<string, unknown>).bind = undefined;
    const missingBind = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "self" } },
      unbindOnly,
    );
    expect(missingBind.reply?.status).toBe(503);
    expect(missingBind.reply?.error?.code).toBe("AGENT_LINK_UNAVAILABLE");
    expect(missingBind.calls).not.toContain("readJsonBodyOrReply");
    expect(unbindOnly.unbind).not.toHaveBeenCalled();
  });

  it("self 模式代次冲突返回与 /unbind 相同的 409 STALE_BINDING 映射", async () => {
    const stale = Object.assign(new Error("stale binding"), { code: "STALE_BINDING" });
    const selfPorts = makeSpyPorts({
      unbind: vi.fn(async () => {
        throw stale;
      }),
    });
    const selfResult = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 1, mode: "self" } },
      selfPorts,
    );
    const unbindPorts = makeSpyPorts({
      unbind: vi.fn(async () => {
        throw stale;
      }),
    });
    const unbindResult = await invokeRoute(
      { method: "POST", path: "/agent-links/unbind", body: { sessionUid: "sess-1", expectedGeneration: 1 } },
      unbindPorts,
    );
    expect(selfResult.reply?.status).toBe(409);
    expect(selfResult.reply?.error?.code).toBe("AGENT_LINK_STALE_BINDING");
    expect(selfResult.reply?.status).toBe(unbindResult.reply?.status);
    expect(selfResult.reply?.error?.code).toBe(unbindResult.reply?.error?.code);
    expect(selfResult.reply?.error?.message).toBe("绑定已发生变化，请刷新后重试。");
  });

  it("普通 mode:direct/command 绑定仍走 bind 端口并返回非空 binding，目标字段缺失仍 400", async () => {
    for (const mode of ["direct", "command"] as const) {
      const ports = makeSpyPorts();
      const result = await invokeRoute(
        { method: "POST", path: "/agent-links/bind", body: bindPayload({ mode }) },
        ports,
      );
      expect(result.reply?.status).toBe(200);
      expect(result.reply?.data).toEqual({ binding: BINDING_FIXTURE });
      expect(ports.bind).toHaveBeenCalledTimes(1);
      expect(ports.unbind).not.toHaveBeenCalled();
    }

    const missingTargetPorts = makeSpyPorts();
    const missingTarget = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "direct" } },
      missingTargetPorts,
    );
    expect(missingTarget.reply?.status).toBe(400);
    expect(missingTarget.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(missingTargetPorts.bind).not.toHaveBeenCalled();
    expect(missingTargetPorts.unbind).not.toHaveBeenCalled();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Deep JSON body handling (Y-2)                                                          */
/* ----------------------------------------------------------------------------------------- */

describe("JSON 请求体深度与重复键（Y-2）", () => {
  it("约 20000 层嵌套 JSON 原始请求体返回 400 而非 500，后续正常请求仍可用", async () => {
    const ports = makeSpyPorts();
    const deepRaw = '{"a":'.repeat(20000) + "1" + "}".repeat(20000);
    const deep = await invokeRoute({ method: "POST", path: "/agent-links/bind", rawText: deepRaw }, ports);
    expect(deep.reply?.status).toBe(400);
    expect(deep.reply?.status).not.toBe(500);
    expect(deep.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(ports.bind).not.toHaveBeenCalled();
    expect(ports.unbind).not.toHaveBeenCalled();

    const follow = await invokeRoute(
      { method: "POST", path: "/agent-links/bind", body: { sessionUid: "sess-1", expectedGeneration: 2, mode: "self" } },
      ports,
    );
    expect(follow.reply?.status).toBe(200);
    expect(follow.reply?.data).toEqual({ binding: null });
    expect(ports.unbind).toHaveBeenCalledTimes(1);
  });

  it("浅层嵌套仍可正常处理，超过深度上限的合法 JSON 返回 400", async () => {
    const shallow = '{"sessionUid":"sess-1","expectedGeneration":2,"mode":"self","title":'
      + "[".repeat(120) + "]".repeat(120) + "}";
    const shallowPorts = makeSpyPorts();
    const ok = await invokeRoute({ method: "POST", path: "/agent-links/bind", rawText: shallow }, shallowPorts);
    expect(ok.reply?.status).toBe(200);
    expect(ok.reply?.data).toEqual({ binding: null });
    expect(shallowPorts.unbind).toHaveBeenCalledTimes(1);

    const deep = '{"sessionUid":"sess-1","expectedGeneration":2,"mode":"self","title":'
      + "[".repeat(200) + "]".repeat(200) + "}";
    const deepPorts = makeSpyPorts();
    const refused = await invokeRoute({ method: "POST", path: "/agent-links/bind", rawText: deep }, deepPorts);
    expect(refused.reply?.status).toBe(400);
    expect(refused.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(deepPorts.unbind).not.toHaveBeenCalled();
    expect(deepPorts.bind).not.toHaveBeenCalled();
  });

  it("浅层重复键仍以 400 DUPLICATE_FIELD 拒绝且不调用端口", async () => {
    const ports = makeSpyPorts();
    const raw = '{"sessionUid":"sess-1","sessionUid":"sess-2","expectedGeneration":2,"mode":"self"}';
    const duplicate = await invokeRoute({ method: "POST", path: "/agent-links/bind", rawText: raw }, ports);
    expect(duplicate.reply?.status).toBe(400);
    expect(duplicate.reply?.error?.code).toBe("AGENT_LINK_DUPLICATE_FIELD");
    expect(ports.unbind).not.toHaveBeenCalled();
    expect(ports.bind).not.toHaveBeenCalled();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. wouldLoop dual namespace (O1)                                                          */
/* ----------------------------------------------------------------------------------------- */

class FakeDshDriver implements LinkDriver {
  scope: LinkScope;
  capabilities: LinkCapabilities;
  targets = new Map<string, LinkTarget>();
  inspectCalls: string[] = [];

  constructor(scope: LinkScope) {
    this.scope = scope;
    this.capabilities = {
      tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
      create: true,
      resume: true,
      context: true,
      observe: true,
    };
  }

  async list(): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    return { targets: [...this.targets.values()], complete: true };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    this.inspectCalls.push(nativeId);
    const found = this.targets.get(nativeId);
    return found ? { status: "ready", target: found } : { status: "unknown" };
  }

  async create(input: { title: string; requestId: string; model?: string }): Promise<LinkTarget> {
    const created: LinkTarget = { ...this.scope, nativeId: `created-${this.targets.size + 1}`, title: input.title };
    this.targets.set(created.nativeId, created);
    return created;
  }

  async send(): Promise<LinkResult> {
    return { status: "completed", reply: "synthetic", eventId: "evt-1" };
  }

  async observe(): Promise<LinkTurn[]> {
    return [];
  }
}

function seedDriverTarget(driver: FakeDshDriver, nativeId: string): void {
  driver.targets.set(nativeId, { ...driver.scope, nativeId, title: `目标 ${nativeId}` });
}

function serviceBindInput(patch: Partial<AgentLinkBindExistingInput> = {}): AgentLinkBindExistingInput {
  return {
    sessionUid: "sess_sf_A",
    ...SCOPE,
    tier: "sidebar",
    mode: "command",
    nativeId: "host-A-9",
    ...patch,
  };
}

describe("wouldLoop 双命名空间（O1）", () => {
  it("生产双命名空间：自身宿主会话 ID、互绑环路均抛 LOOPBACK 且在 inspect 之前拦截；无关目标正常绑定", async () => {
    const db = freshDb();
    seedDshSession(db, "sess_sf_A", "host-A-9");
    seedDshSession(db, "sess_sf_B", "host-B-9");
    seedDshSession(db, "sess_sf_C", "host-C-9");
    seedDshSession(db, "sess_sf_D", "host-D-9");
    seedDshSession(db, "sess_sf_X", "host-X-9", "subagent");

    const driver = new FakeDshDriver(SCOPE);
    for (const id of ["host-A-9", "host-B-9", "host-C-9", "host-D-9"]) seedDriverTarget(driver, id);
    const service = new AgentLinkService(db, { authorize: () => true });
    service.registerDriver(driver);
    const store = new AgentLinkStore(db);

    // Self is detected through the host session id mapping, through the raw string, and stays
    // disabled for non-dsh apps or mappings whose host is not dsh.
    expect(store.wouldLoop("sess_sf_A", { app: "dsh", nativeId: "host-A-9" })).toBe(true);
    expect(store.wouldLoop("sess_sf_A", { app: "dsh", nativeId: "sess_sf_A" })).toBe(true);
    expect(store.wouldLoop("sess_sf_A", { app: "codex", nativeId: "host-A-9" })).toBe(false);
    expect(store.wouldLoop("sess_sf_X", { app: "dsh", nativeId: "host-X-9" })).toBe(false);

    await expect(
      service.bindExisting(serviceBindInput({ sessionUid: "sess_sf_A", nativeId: "host-A-9" })),
    ).rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.inspectCalls).toEqual([]);
    expect(service.getBinding("sess_sf_A")).toBeNull();

    // A binds B's host session: valid, one inspect.
    const bound = await service.bindExisting(serviceBindInput({ sessionUid: "sess_sf_A", nativeId: "host-B-9" }));
    expect(bound).toMatchObject({ sessionUid: "sess_sf_A", nativeId: "host-B-9", generation: 1, status: "ready" });
    expect(driver.inspectCalls).toEqual(["host-B-9"]);

    // B binding A's host session closes the loop A -> B -> A; B binding its own host id is self.
    expect(store.wouldLoop("sess_sf_B", { app: "dsh", nativeId: "host-A-9" })).toBe(true);
    await expect(
      service.bindExisting(serviceBindInput({ sessionUid: "sess_sf_B", nativeId: "host-A-9" })),
    ).rejects.toMatchObject({ code: "LOOPBACK" });
    await expect(
      service.bindExisting(serviceBindInput({ sessionUid: "sess_sf_B", nativeId: "host-B-9" })),
    ).rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.inspectCalls).toEqual(["host-B-9"]);
    expect(service.getBinding("sess_sf_B")).toBeNull();

    // Positive control: an unrelated host session stays bindable.
    const control = await service.bindExisting(serviceBindInput({ sessionUid: "sess_sf_C", nativeId: "host-D-9" }));
    expect(control).toMatchObject({ sessionUid: "sess_sf_C", nativeId: "host-D-9", generation: 1, status: "ready" });
    expect(driver.inspectCalls).toEqual(["host-B-9", "host-D-9"]);
  });

  it("无 sf_sessions 行的同串退化命名空间仍逐跳判环（原 core 行为保持）", async () => {
    const db = freshDb();
    const driver = new FakeDshDriver(SCOPE);
    for (const id of ["self-1", "sess-b", "sess-c", "sess-a"]) seedDriverTarget(driver, id);
    const service = new AgentLinkService(db, { authorize: () => true });
    service.registerDriver(driver);
    const store = new AgentLinkStore(db);

    expect(store.wouldLoop("self-1", { app: "dsh", nativeId: "self-1" })).toBe(true);
    await expect(
      service.bindExisting(serviceBindInput({ sessionUid: "self-1", nativeId: "self-1" })),
    ).rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.inspectCalls).toEqual([]);

    await service.bindExisting(serviceBindInput({ sessionUid: "sess-a", nativeId: "sess-b" }));
    await service.bindExisting(serviceBindInput({ sessionUid: "sess-b", nativeId: "sess-c" }));
    expect(driver.inspectCalls).toEqual(["sess-b", "sess-c"]);

    expect(store.wouldLoop("sess-c", { app: "dsh", nativeId: "sess-a" })).toBe(true);
    await expect(
      service.bindExisting(serviceBindInput({ sessionUid: "sess-c", nativeId: "sess-a" })),
    ).rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.inspectCalls).toEqual(["sess-b", "sess-c"]);
    expect(service.getBinding("sess-c")).toBeNull();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 4. End-to-end host assembly + real HTTP routes                                            */
/* ----------------------------------------------------------------------------------------- */

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++workspaceSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function sessionView(
  sessionUid: string,
  hostSessionId: string,
  cwd: string,
  host = "dsh",
): SessionView {
  return {
    sessionUid,
    host,
    sessionId: hostSessionId,
    botId: SEED_BOT_ID,
    botName: "Synthetic Partner",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd,
    title: `会话 ${sessionUid}`,
    status: "idle",
    timelineSummary: null,
    openedAt: TS,
    lastSeenAt: null,
    closedAt: null,
  };
}

function makeEngine(sessions: readonly SessionView[]): AgentLinkHostEngine {
  return {
    getSessionByUid(sessionUid: string) {
      return { ok: true as const, data: sessions.find((session) => session.sessionUid === sessionUid) ?? null, effects: [] };
    },
    getSessionByHostId(host: string, hostSessionId: string) {
      return {
        ok: true as const,
        data: sessions.find((session) => session.host === host && session.sessionId === hostSessionId) ?? null,
        effects: [],
      };
    },
    listRuntimeNodes() {
      return { ok: true as const, data: [], effects: [] };
    },
  };
}

function createFakeHostContext(): HostContextLike {
  const handlers = new Map<string, Array<{ listener: (...args: unknown[]) => unknown }>>();
  const services = new Map<string, unknown>([
    ["tools", { include: () => () => {} }],
    ["systemPrompt", { context: () => () => {} }],
    ["agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null }],
  ]);
  return {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener };
      list.push(entry);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as HostContextLike;
}

function createSyntheticController(
  seeds: Array<{ sessionId: string; cwd: string; title: string }>,
): DshLinkSessionControllerLike {
  const sessions = new Map<string, { sessionId: string; cwd: string; title: string }>();
  for (const seed of seeds) sessions.set(seed.sessionId, { ...seed });
  let created = 0;
  return {
    async list(): Promise<unknown> {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          cwd: session.cwd,
          origin: "user",
          formatStatus: "current",
          projections: { kind: "title", values: { title: session.title } },
        })),
      };
    },
    async create(request: Record<string, unknown>): Promise<unknown> {
      created += 1;
      const sessionId = `created-session-${created}`;
      const cwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : root;
      sessions.set(sessionId, { sessionId, cwd, title: "" });
      return { sessionId };
    },
    async rename(request: { sessionId: string; title: string }): Promise<unknown> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      session.title = request.title;
      return { title: request.title };
    },
    async prompt(): Promise<unknown> {
      return { accepted: true };
    },
    async state(): Promise<unknown> {
      return { running: false, queue: [] };
    },
    async events(): Promise<unknown> {
      return { records: [], hasMore: false };
    },
  };
}

function fakeDiscovery(): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
  }));
}

interface FixtureSession {
  readonly sessionUid: string;
  readonly hostSessionId: string;
}

interface HostFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly assembly: AgentLinkHostAssembly;
  readonly inspectCalls: string[];
}

function createHostFixture(options: {
  tag: string;
  sessions: readonly FixtureSession[];
  targets: readonly { sessionId: string; title: string }[];
}): HostFixture {
  const workspace = newWorkspace(options.tag);
  const db = freshDb();
  for (const session of options.sessions) {
    seedDshSession(db, session.sessionUid, session.hostSessionId);
  }
  const sessions = options.sessions.map((session) =>
    sessionView(session.sessionUid, session.hostSessionId, workspace));
  const engine = makeEngine(sessions);
  const controller = createSyntheticController(
    options.targets.map((target) => ({ sessionId: target.sessionId, cwd: workspace, title: target.title })),
  );
  const inspectCalls: string[] = [];
  const assembly = createAgentLinkHostAssembly({
    ctx: createFakeHostContext(),
    controlDb: db,
    engine,
    getSessionController: () => controller,
    drivers: {
      createDshDriver: (driverOptions) => {
        const driver = createDshLinkDriver(driverOptions);
        const original = driver.inspect.bind(driver);
        driver.inspect = async (nativeId: string) => {
          inspectCalls.push(nativeId);
          return original(nativeId);
        };
        return driver;
      },
      discoverMetadata: async () => fakeDiscovery(),
    },
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, assembly, inspectCalls };
}

function makeHostRouteCaller(ports: AgentLinkRoutePorts) {
  return async (method: string, path: string, body?: Record<string, unknown>) => {
    const queryIndex = path.indexOf("?");
    const subpath = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
    const sp = new URLSearchParams(queryIndex >= 0 ? path.slice(queryIndex + 1) : "");
    const replies: Reply[] = [];
    const rctx = {
      method,
      subpath,
      seg: subpath.split("/").filter((part) => part.length > 0),
      sp,
      isOwner: true,
      readJsonBodyOrReply: async () => ({ body: body ?? {}, rawText: JSON.stringify(body ?? {}) }),
      sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
        replies.push({ status, ok, data, error });
      },
      requireOwner: () => true,
      panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
        panelAttribution(owner, actorId, delegationRef),
    } as unknown as RouteContext;
    const handled = await tryHandleAgentLinkRoutes(rctx, ports);
    return { handled, replies, reply: replies[replies.length - 1] as Reply | undefined };
  };
}

function scopeFromProbe(reply: Reply | undefined, app: LinkApp): LinkScope {
  const data = reply?.data as { entries?: Array<{ app: LinkApp; scope: LinkScope | null }> } | undefined;
  const scope = data?.entries?.find((entry) => entry.app === app)?.scope ?? null;
  if (!scope) throw new Error(`probe did not return a scope for ${app}`);
  return scope;
}

describe("总装端到端回归（真实 assembly + HTTP 路由）", () => {
  it("mode:self 经真实 routePorts.unbind 返回 200 {binding:null}，库内 unbound、代次+1、turns 清空；非法/过期代次不触碰库", async () => {
    const f = createHostFixture({
      tag: "self-e2e",
      sessions: [
        { sessionUid: "sess_sf_self_1", hostSessionId: "host-uuid-self-1" },
        { sessionUid: "sess_sf_other_2", hostSessionId: "host-uuid-other-2" },
      ],
      targets: [
        { sessionId: "native-A", title: "合成目标甲" },
        { sessionId: "native-B", title: "合成目标乙" },
      ],
    });
    const call = makeHostRouteCaller(f.assembly.routePorts);
    const probe = await call("POST", "/agent-links/probe", { deviceId: "local", app: "dsh", sessionUid: "sess_sf_self_1" });
    expect(probe.reply?.status).toBe(200);
    const scope = scopeFromProbe(probe.reply, "dsh");
    const baseBind = {
      sessionUid: "sess_sf_self_1",
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      title: "合成目标甲",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    };
    const bound = await call("POST", "/agent-links/bind", { ...baseBind, expectedGeneration: null, nativeId: "native-A" });
    expect(bound.reply?.status).toBe(200);
    expect(bound.reply?.data).toMatchObject({
      binding: { sessionUid: "sess_sf_self_1", generation: 1, nativeId: "native-A", status: "ready" },
    });

    const marker = "留存正文标记-7f3a";
    f.db.prepare(
      `INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, created_at) VALUES (?,?,?,?,?,?,?)`,
    ).run("sess_sf_self_1", 1, 1, "user", marker, "evt-turn-1", TS);

    const selfReply = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: 1,
      mode: "self",
    });
    expect(selfReply.reply?.status).toBe(200);
    expect(selfReply.reply?.ok).toBe(true);
    expect(selfReply.reply?.data).toEqual({ binding: null });
    expect(JSON.stringify(selfReply.reply?.data)).not.toContain(marker);

    const after = await call("GET", "/agent-links/binding?sessionUid=sess_sf_self_1");
    expect(after.reply?.status).toBe(200);
    expect(after.reply?.data).toEqual({ binding: null });
    expect(JSON.stringify(after.reply?.data)).not.toContain(marker);
    expect(f.db.prepare(
      `SELECT status, generation, native_id AS nativeId FROM sf_agent_link_bindings WHERE session_uid = ?`,
    ).get("sess_sf_self_1")).toMatchObject({ status: "unbound", generation: 2, nativeId: null });
    expect(Number(f.db.prepare(
      `SELECT COUNT(*) AS n FROM sf_agent_link_turns WHERE session_uid = ?`,
    ).get("sess_sf_self_1")?.n)).toBe(0);

    // Rebind on the unbound tombstone generation (2), then keep a turn to prove rejected self
    // calls leave the active binding, its generation and its retained turns untouched.
    const rebound = await call("POST", "/agent-links/bind", {
      ...baseBind,
      expectedGeneration: 2,
      nativeId: "native-B",
      title: "合成目标乙",
    });
    expect(rebound.reply?.status).toBe(200);
    expect(rebound.reply?.data).toMatchObject({ binding: { generation: 3, nativeId: "native-B", status: "ready" } });
    const markerKept = "留存正文标记-9c2e";
    f.db.prepare(
      `INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, created_at) VALUES (?,?,?,?,?,?,?)`,
    ).run("sess_sf_self_1", 3, 1, "assistant", markerKept, "evt-turn-2", TS);
    const bindingSnapshot = () => f.db.prepare(
      `SELECT status, generation, native_id AS nativeId, title FROM sf_agent_link_bindings WHERE session_uid = ?`,
    ).get("sess_sf_self_1");
    const turnSnapshot = () => f.db.prepare(
      `SELECT generation, seq, role, text, event_id AS eventId FROM sf_agent_link_turns WHERE session_uid = ? ORDER BY seq`,
    ).all("sess_sf_self_1");
    const beforeInvalid = { binding: bindingSnapshot(), turns: turnSnapshot() };
    expect(beforeInvalid.binding).toMatchObject({ status: "ready", generation: 3, nativeId: "native-B" });
    expect(beforeInvalid.turns).toEqual([
      { generation: 3, seq: 1, role: "assistant", text: markerKept, eventId: "evt-turn-2" },
    ]);

    const nullSelf = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: null,
      mode: "self",
    });
    const missingSelf = await call("POST", "/agent-links/bind", { sessionUid: "sess_sf_self_1", mode: "self" });
    const negativeSelf = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: -1,
      mode: "self",
    });
    const stringSelf = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: "3",
      mode: "self",
    });
    for (const reply of [nullSelf, missingSelf, negativeSelf, stringSelf]) {
      expect(reply.reply?.status).toBe(400);
      expect(reply.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    }
    const unbindNull = await call("POST", "/agent-links/unbind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: null,
    });
    expect(unbindNull.reply?.status).toBe(nullSelf.reply?.status);
    expect(unbindNull.reply?.error?.code).toBe(nullSelf.reply?.error?.code);
    expect({ binding: bindingSnapshot(), turns: turnSnapshot() }).toEqual(beforeInvalid);

    const staleSelf = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: 2,
      mode: "self",
    });
    const staleUnbind = await call("POST", "/agent-links/unbind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: 2,
    });
    expect(staleSelf.reply?.status).toBe(409);
    expect(staleSelf.reply?.error?.code).toBe("AGENT_LINK_STALE_BINDING");
    expect(staleSelf.reply?.status).toBe(staleUnbind.reply?.status);
    expect(staleSelf.reply?.error?.code).toBe(staleUnbind.reply?.error?.code);
    expect({ binding: bindingSnapshot(), turns: turnSnapshot() }).toEqual(beforeInvalid);

    const finalSelf = await call("POST", "/agent-links/bind", {
      sessionUid: "sess_sf_self_1",
      expectedGeneration: 3,
      mode: "self",
    });
    expect(finalSelf.reply?.status).toBe(200);
    expect(finalSelf.reply?.data).toEqual({ binding: null });
    expect(JSON.stringify(finalSelf.reply?.data)).not.toContain(markerKept);
    expect(bindingSnapshot()).toMatchObject({ status: "unbound", generation: 4, nativeId: null });
    expect(turnSnapshot()).toEqual([]);
  });

  it("双命名空间回环经真实总装在 inspect 前被拒（400），正向目标仍可绑定", async () => {
    const f = createHostFixture({
      tag: "loop-e2e",
      sessions: [
        { sessionUid: "sess_sf_A_uid", hostSessionId: "host-A-9" },
        { sessionUid: "sess_sf_B_uid", hostSessionId: "host-B-9" },
        { sessionUid: "sess_sf_C_uid", hostSessionId: "host-C-9" },
        { sessionUid: "sess_sf_D_uid", hostSessionId: "host-D-9" },
      ],
      targets: [
        { sessionId: "host-A-9", title: "合成目标 A" },
        { sessionId: "host-B-9", title: "合成目标 B" },
        { sessionId: "host-D-9", title: "合成目标 D" },
      ],
    });
    const call = makeHostRouteCaller(f.assembly.routePorts);
    const probe = await call("POST", "/agent-links/probe", { deviceId: "local", app: "dsh", sessionUid: "sess_sf_A_uid" });
    expect(probe.reply?.status).toBe(200);
    const scope = scopeFromProbe(probe.reply, "dsh");
    const payload = (sessionUid: string, nativeId: string) => ({
      sessionUid,
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId,
      title: "合成目标",
      tier: "sidebar",
      mode: "command",
      keepContext: false,
    });
    const bindingCount = (sessionUid: string) =>
      Number(f.db.prepare(
        `SELECT COUNT(*) AS n FROM sf_agent_link_bindings WHERE session_uid = ?`,
      ).get(sessionUid)?.n ?? 0);

    const inspectBefore = f.inspectCalls.length;
    const selfBind = await call("POST", "/agent-links/bind", payload("sess_sf_A_uid", "host-A-9"));
    expect(selfBind.reply?.status).toBe(400);
    expect(selfBind.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(bindingCount("sess_sf_A_uid")).toBe(0);
    expect(f.inspectCalls.length).toBe(inspectBefore);

    const aToB = await call("POST", "/agent-links/bind", payload("sess_sf_A_uid", "host-B-9"));
    expect(aToB.reply?.status).toBe(200);
    expect(aToB.reply?.data).toMatchObject({
      binding: { sessionUid: "sess_sf_A_uid", nativeId: "host-B-9", status: "ready" },
    });

    const inspectBeforeLoop = f.inspectCalls.length;
    const bToA = await call("POST", "/agent-links/bind", payload("sess_sf_B_uid", "host-A-9"));
    expect(bToA.reply?.status).toBe(400);
    expect(bToA.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(bindingCount("sess_sf_B_uid")).toBe(0);
    expect(f.inspectCalls.length).toBe(inspectBeforeLoop);

    const bSelf = await call("POST", "/agent-links/bind", payload("sess_sf_B_uid", "host-B-9"));
    expect(bSelf.reply?.status).toBe(400);
    expect(bSelf.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
    expect(bindingCount("sess_sf_B_uid")).toBe(0);
    expect(f.inspectCalls.length).toBe(inspectBeforeLoop);

    const cToD = await call("POST", "/agent-links/bind", payload("sess_sf_C_uid", "host-D-9"));
    expect(cToD.reply?.status).toBe(200);
    expect(cToD.reply?.data).toMatchObject({
      binding: { sessionUid: "sess_sf_C_uid", nativeId: "host-D-9", status: "ready" },
    });
    expect(bindingCount("sess_sf_A_uid")).toBe(1);
    expect(bindingCount("sess_sf_C_uid")).toBe(1);
    expect(Number(f.db.prepare(`SELECT COUNT(*) AS n FROM sf_agent_link_bindings`).get()?.n)).toBe(2);
  });
});
