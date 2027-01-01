/**
 * O-02 writer-lease regressions (host + storage + HTTP).
 *
 * The Bots console used to implement “释放编辑权限” by POSTing
 * `/writer/takeover` with an invented `panel-released-${Date.now()}` session,
 * which closed the real lease and inserted a fresh 30-minute lease owned by a
 * non-existent session. These tests lock down the truthful replacement:
 * `/writer/release` closes the holder's row and inserts nothing else, so the
 * BOT stays writable and the state survives a reload.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } } as const;
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } } as const;
const API_PREFIX = "/superfish/api";
type Listener = (...args: unknown[]) => unknown;

function createFakeHostContext() {
  return {
    on(_event: string, _listener: Listener, _options?: unknown): () => void {
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

interface CapturedResponse {
  statusCode: number;
  payload: string;
  writeHead(code: number): void;
  setHeader(): void;
  end(chunk?: unknown): void;
}

function createResponse(): CapturedResponse {
  const res: CapturedResponse = {
    statusCode: 0,
    payload: "",
    writeHead(code: number) {
      res.statusCode = code;
    },
    setHeader() {},
    end(chunk?: unknown) {
      res.payload += String(chunk ?? "");
    },
  };
  return res;
}

async function callApi(
  handle: SuperfishRuntimeHandle,
  method: string,
  path: string,
  body?: unknown,
  peer: object = OWNER_PEER,
): Promise<{ statusCode: number; json: { ok: boolean; data?: any; error?: { code: string; message: string } } }> {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const stream = Readable.from(raw.length > 0 ? [Buffer.from(raw, "utf8")] : []);
  const req = Object.assign(stream, {
    method,
    url: API_PREFIX + path,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(raw)),
    },
  });
  const res = createResponse();
  await handle.panelHandler(req as never, res as never, peer as never);
  return { statusCode: res.statusCode, json: JSON.parse(res.payload) as never };
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      await run();
    } catch {
      /* best effort */
    }
  }
});

function boot(dataDir?: string): { handle: SuperfishRuntimeHandle; dir: string } {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "sf-o02-writer-"));
  const handle = applyForTest(createFakeHostContext(), {
    dataDir: dir,
    aiWorkerEnabled: false,
    allowUnauthenticatedLocalOwner: false,
    factoryPresetOnBoot: false,
    stationRelayOnBoot: false,
    corpusBackfillOnBoot: false,
  });
  cleanup.push(async () => {
    try {
      await handle.disposeAsync();
    } catch {
      /* already disposed for a reload */
    }
  });
  if (!dataDir) {
    cleanup.push(() => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
  }
  return { handle, dir };
}

interface WriterRow {
  writer_id: string;
  session_uid: string;
  status: string;
  released_at: string | null;
  release_reason: string | null;
  expires_at: string | null;
}

function writerRows(handle: SuperfishRuntimeHandle, botId: string): WriterRow[] {
  const storage = (handle.engine as unknown as {
    storage: { controlDb: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } };
  }).storage;
  const rows = storage.controlDb
    .prepare("SELECT writer_id, session_uid, status, released_at, release_reason, expires_at FROM sf_bot_writers WHERE bot_id = ? ORDER BY rowid")
    .all(botId);
  return rows as WriterRow[];
}

interface Fixture {
  handle: SuperfishRuntimeHandle;
  dir: string;
  botId: string;
  s1: string;
  s2: string;
}

function setup(dataDir?: string): Fixture {
  const { handle, dir } = boot(dataDir);
  const bot = handle.engine.createBot({ name: "O-02 单写者回归 BOT" }, "owner");
  expect(bot.ok).toBe(true);
  if (!bot.ok) throw new Error("createBot failed");
  const suffix = String(Date.now());
  const one = handle.engine.upsertSession({ host: "dsh", sessionId: `o02-s1-${suffix}`, botId: bot.data.botId });
  const two = handle.engine.upsertSession({ host: "dsh", sessionId: `o02-s2-${suffix}`, botId: bot.data.botId });
  expect(one.ok && two.ok).toBe(true);
  if (!one.ok || !two.ok) throw new Error("upsertSession failed");
  return {
    handle,
    dir,
    botId: bot.data.botId,
    s1: one.data.sessionUid,
    s2: two.data.sessionUid,
  };
}

describe("O-02 BOT writer lease release regressions", () => {
  it("真实释放：关闭原会话租约、不生成假身份/新租约，释放后其他真实会话可立即获取", async () => {
    const { handle, botId, s1, s2 } = setup();
    const acq = await callApi(handle, "POST", `/bots/${botId}/writer/acquire`, { sessionUid: s1 });
    expect(acq.json.ok).toBe(true);
    expect(acq.json.data.sessionUid).toBe(s1);
    const held = handle.engine.getBotDetail(botId);
    expect(held.ok && held.data?.activeWriter?.sessionUid).toBe(s1);

    const rel = await callApi(handle, "POST", `/bots/${botId}/writer/release`, {
      fromSessionUid: s1,
      reason: "owner_panel_release",
      actor: "owner",
    });
    expect(rel.json.ok).toBe(true);
    expect(rel.json.data.sessionUid).toBe(s1);
    expect(rel.json.data.status).toBe("transferred_out");
    expect(rel.json.data.releasedAt).toBeTruthy();

    const after = handle.engine.getBotDetail(botId);
    expect(after.ok && after.data?.activeWriter).toBeNull();

    const rows = writerRows(handle, botId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.session_uid).toBe(s1);
    expect(rows[0]!.status).toBe("transferred_out");
    expect(rows[0]!.released_at).toBeTruthy();
    expect(rows[0]!.release_reason).toBe("owner_panel_release");
    expect(rows.some((r) => r.session_uid.startsWith("panel-released-"))).toBe(false);
    expect(rows.filter((r) => r.status === "active")).toHaveLength(0);

    const audits = handle.engine.listAudits(200);
    expect(audits.ok).toBe(true);
    if (audits.ok) {
      const row = audits.data.find((a) => a.action === "bot.writer.release" && a.targetId === botId);
      expect(row).toBeTruthy();
      expect(row?.decision).toBe("allow");
      expect(row?.actorId).toBe("owner");
      expect(row?.onBehalfOf).toBe("human:owner");
      expect(row?.recordedBy).toBe("panel:http");
    }

    // No successorship is invented: a real session can acquire immediately.
    const next = handle.engine.acquireBotWriter(botId, s2, 60_000);
    expect(next.ok).toBe(true);
    if (next.ok) expect(next.data.sessionUid).toBe(s2);
    expect(writerRows(handle, botId).filter((r) => r.status === "active")).toHaveLength(1);
  }, 45_000);

  it("释放后重载 + 陈旧释放请求：重启同一数据目录仍无 activeWriter；旧 fromSessionUid 不能误释放新租约", async () => {
    const first = setup();
    const { botId, s1, s2 } = first;
    expect((await callApi(first.handle, "POST", `/bots/${botId}/writer/acquire`, { sessionUid: s1 })).json.ok).toBe(true);
    expect((await callApi(first.handle, "POST", `/bots/${botId}/writer/release`, { fromSessionUid: s1, reason: "owner_panel_release" })).json.ok).toBe(true);
    await first.handle.disposeAsync();

    // Reload: a brand-new runtime opened on the same data dir.
    const second = boot(first.dir);
    const reloaded = second.handle.engine.getBotDetail(botId);
    expect(reloaded.ok && reloaded.data?.activeWriter).toBeNull();
    expect(writerRows(second.handle, botId).filter((r) => r.status === "active")).toHaveLength(0);
    expect(writerRows(second.handle, botId).some((r) => r.session_uid.startsWith("panel-released-"))).toBe(false);

    const reacquired = second.handle.engine.acquireBotWriter(botId, s2, 60_000);
    expect(reacquired.ok).toBe(true);

    // A stale release request still naming the old holder must not free s2's lease.
    const stale = await callApi(second.handle, "POST", `/bots/${botId}/writer/release`, {
      fromSessionUid: s1,
      reason: "stale_panel_release",
    });
    expect(stale.json.ok).toBe(false);
    expect(stale.json.error?.code).toBe("BOT_WRITER_NOT_HOLDER");
    const still = second.handle.engine.getBotDetail(botId);
    expect(still.ok && still.data?.activeWriter?.sessionUid).toBe(s2);

    // Empty/missing fromSessionUid is rejected as well.
    const empty = await callApi(second.handle, "POST", `/bots/${botId}/writer/release`, { reason: "missing_holder" });
    expect(empty.json.ok).toBe(false);
    expect(empty.json.error?.code).toBe("BOT_WRITER_NOT_HOLDER");
    expect(writerRows(second.handle, botId).filter((r) => r.status === "active")).toHaveLength(1);
  }, 60_000);

  it("租约过期 + 重载：短 TTL 到期后跨重启仍可由另一真实会话非强制 takeover 接管", async () => {
    const first = setup();
    const { botId, s1, s2 } = first;
    const acq = first.handle.engine.acquireBotWriter(botId, s1, 1000);
    expect(acq.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await first.handle.disposeAsync();

    const second = boot(first.dir);
    const before = second.handle.engine.getBotDetail(botId);
    expect(before.ok && before.data?.activeWriter?.sessionUid).toBe(s1);
    expect(before.ok && before.data?.activeWriter?.expiresAt).toBeTruthy();

    const taken = second.handle.engine.takeoverWriter(botId, s2, "expired_reclaim", "owner", false);
    expect(taken.ok).toBe(true);
    if (taken.ok) expect(taken.data.sessionUid).toBe(s2);
    expect(writerRows(second.handle, botId).filter((r) => r.status === "active")).toHaveLength(1);
  }, 60_000);

  it("非所有者不能释放租约；释放接口不会把租约交给调用者捏造的会话", async () => {
    const { handle, botId, s1 } = setup();
    expect((await callApi(handle, "POST", `/bots/${botId}/writer/acquire`, { sessionUid: s1 })).json.ok).toBe(true);

    const denied = await callApi(
      handle,
      "POST",
      `/bots/${botId}/writer/release`,
      { fromSessionUid: s1, reason: "guest_attempt" },
      GUEST_PEER,
    );
    expect(denied.json.ok).toBe(false);
    expect(denied.statusCode === 401 || denied.statusCode === 403).toBe(true);

    const still = handle.engine.getBotDetail(botId);
    expect(still.ok && still.data?.activeWriter?.sessionUid).toBe(s1);
    expect(writerRows(handle, botId)).toHaveLength(1);
    expect(writerRows(handle, botId)[0]!.status).toBe("active");
  }, 45_000);

  it("write 面静态守卫：Bots 控制台不再出现 panel-released 伪会话，释放走 /writer/release", async () => {
    const { readFileSync } = await import("node:fs");
    const { join: joinPath } = await import("node:path");
    const page = readFileSync(joinPath(process.cwd(), "src", "client", "field", "FieldCollabToolsSection.tsx"), "utf8");
    expect(page).not.toMatch(/["'`]panel-released-/);
    expect(page).toContain("/writer/release");
    expect(page).toContain("fromSessionUid");
    const route = readFileSync(joinPath(process.cwd(), "src", "host", "routes", "bots-functions-routes.ts"), "utf8");
    expect(route).toContain('seg[3] === "release"');
    expect(route).toContain("releaseWriter(");
    const goalDialogue = readFileSync(
      joinPath(process.cwd(), "src", "client", "stage-n1", "project-follow", "GoalDialogue.tsx"),
      "utf8",
    );
    const combined = goalDialogue + "\n" + page;
    expect(combined).not.toMatch(/setDrafts\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{[\s\S]{0,400}?saveSteeringDraft/);
    expect(goalDialogue).toContain("function send(");
    expect(goalDialogue).toContain('onQuestion("")');
  });
});
