/**
 * Sample 2 Backend — WP8 three-level forward service + presented-ref resolver tests.
 *
 * Covers:
 *  - three forward modes (to_peer / to_session default draft / cross_tool);
 *  - requestId idempotency: 5 repeats => exactly 1 sf_forward_records row and 1 delivery call;
 *  - default to_session = placed_in_draft (promptSession callCount 0, sf_forward_drafts persisted);
 *  - cross_tool copyMarkdown has readable project/session names and no bare UUID-only header;
 *  - resolvePresentedRef rejects origin/scheme/path traversal/duplicate parameters.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  ensureSample2Schema,
  seedSample2Preview,
} from "../src/storage/placement-store.ts";
import { ForwardService, buildForwardCopyMarkdown, buildForwardDraftText } from "../src/app/forward-service.ts";
import {
  isSafePresentedPath,
  parsePresentedRefUrl,
  resolvePresentedRef,
} from "../src/app/presented-ref-resolver.ts";
import {
  createSample2Backend,
  handleSample2Api,
  registerSample2BackendRoutes,
  type Sample2BackendHandle,
} from "../src/host/routes/forward-routes.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* closed */
    }
  });
  ensureMigrations(db, "control");
  ensureSample2Schema(db);
  seedSample2Preview(db);
  return db;
}

interface CapturedResponse {
  status: number;
  body: any;
  text: string;
}

async function call(
  handle: Sample2BackendHandle,
  method: string,
  url: string,
  body?: unknown,
  peer?: { principal?: { kind?: string; id?: string } },
): Promise<CapturedResponse> {
  const result: CapturedResponse = { status: 0, body: null, text: "" };
  const req: any = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) };
  const res: any = {
    writeHead(status: number) {
      result.status = status;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handle.handleRequest(req, res, peer);
  return result;
}

const OWNER = { principal: { kind: "owner", id: "human-owner-1" } };
const VIEWER = { principal: { kind: "user", id: "viewer-1" } };

function newBackend(db: SqlDatabase, extra: Record<string, unknown> = {}): Sample2BackendHandle {
  return createSample2Backend({
    db,
    now: () => "2026-12-25T10:00:00.000Z",
    ...extra,
  });
}

describe("sample 2 schema helpers and context card", () => {
  it("ensureSample2Schema / seedSample2Preview are idempotent and the seeded context card matches the contract", async () => {
    const db = freshDb();
    expect(() => ensureSample2Schema(db)).not.toThrow();
    expect(() => seedSample2Preview(db)).not.toThrow();
    const backend = newBackend(db, { autoInit: false });

    const card = await call(backend, "GET", "/superfish/api/v3/context-card?sessionUid=sess_writer");
    expect(card.status).toBe(200);
    expect(card.body.ok).toBe(true);
    expect(card.body.data.projectKey).toBe("proj_yanwen_ep3");
    expect(card.body.data.projectName).toBe("言纹 · 第 3 集");
    expect(card.body.data.streamId).toBe("line_script");
    expect(card.body.data.streamName).toBe("剧本工作线");
    expect(card.body.data.bot.name).toBe("编剧阿纸");
    expect(card.body.data.bot.modelLabel).toBe("deepseek-flash");
    expect(card.body.data.bot.deviceLabel).toBe("本机 DESKTOP");
    expect(card.body.data.bot.agentLabel).toBe("DSH 原生");
    expect(card.body.data.bot.runtimeSource).toBe("inherited");
    expect(card.body.data.bot.runtimeSourceLabel).toBe("继承自会话设置");
    expect(card.body.data.peers.length).toBe(4);
    const peerNames = card.body.data.peers.map((p: any) => p.name).join(",");
    expect(peerNames).toContain("分镜师老白");
    expect(peerNames).toContain("剪辑阿剪");
    expect(peerNames).toContain("混音师小满");
    expect(peerNames).toContain("外部协作伙伴");
    const laobai = card.body.data.peers.find((p: any) => p.name === "分镜师老白");
    expect(laobai.deviceLabel).toBe("远端工作站 WIN-STUDIO-02");
    expect(laobai.agentLabel).toBe("Codex CLI");
    expect(laobai.modelLabel).toBe("gpt-5.2-codex");
    expect(laobai.status).toBe("idle");
    const ajian = card.body.data.peers.find((p: any) => p.name === "剪辑阿剪");
    expect(ajian.status).toBe("running");
    expect(ajian.currentTaskText).toBe("重绘 24 秒牌匾镜头");
    expect(ajian.agentLabel).toBe("Claude Code");
    const bridge = card.body.data.peers.find((p: any) => p.name === "外部协作伙伴");
    expect(bridge.status).toBe("external_bridge");

    const options = await call(backend, "GET", "/superfish/api/v3/runtime-options");
    expect(options.status).toBe(200);
    const local = options.body.data.options.find((o: any) => o.deviceLabel === "本机 DESKTOP");
    expect(local).toBeTruthy();
    expect(local.agents.some((a: any) => a.agentLabel === "DSH 原生" && a.models.includes("deepseek-flash"))).toBe(true);
    const remote = options.body.data.options.find((o: any) => o.deviceLabel.includes("WIN-STUDIO-02"));
    expect(remote.agents.some((a: any) => a.agentLabel === "Codex CLI" && a.models.includes("gpt-5.2-codex"))).toBe(true);
  });

  it("POST /context-card/assign-stream requires owner and changes stream only (session title unchanged)", async () => {
    const db = freshDb();
    const backend = newBackend(db);
    const denied = await call(backend, "POST", "/superfish/api/v3/context-card/assign-stream", {
      sessionUid: "sess_writer",
      streamId: "line_visual",
    }, VIEWER);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");

    const before = await call(backend, "GET", "/superfish/api/v3/context-card?sessionUid=sess_writer");
    const ok = await call(backend, "POST", "/superfish/api/v3/context-card/assign-stream", {
      sessionUid: "sess_writer",
      streamId: "line_visual",
    }, OWNER);
    expect(ok.status).toBe(200);
    expect(ok.body.data.streamName).toBe("画面与镜头");
    expect(ok.body.data.sessionTitleUnchanged).toBe(true);
    const after = await call(backend, "GET", "/superfish/api/v3/context-card?sessionUid=sess_writer");
    expect(after.body.data.streamName).toBe("画面与镜头");
    expect(after.body.data.sessionTitle).toBe(before.body.data.sessionTitle);
  });
});

describe("WP8 three-level forwarding", () => {
  it("to_peer: five identical requestId submits -> one sf_forward_records row and one delivery call", () => {
    const db = freshDb();
    const deliverPeer = vi.fn();
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z", deliverPeer });
    const request = {
      kind: "to_peer" as const,
      targetBotId: "bot_storyboard",
      text: "这段分镜按六个镜头来改。",
      note: "按这段改成 6 个镜头",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      requestId: "req-peer-0001",
    };
    const results = [0, 1, 2, 3, 4].map(() => service.submit(request));
    for (const result of results) expect(result.ok).toBe(true);
    if (!results[0].ok) return;
    expect(results[0].data.mode).toBe("sent_to_peer");
    expect(results[0].data.deduplicated).toBe(false);
    expect(results[1].data.deduplicated).toBe(true);
    expect(results[1].data.forwardId).toBe(results[0].data.forwardId);
    expect(deliverPeer).toHaveBeenCalledTimes(1);
    const count = db.prepare(`SELECT COUNT(*) AS n FROM sf_forward_records WHERE request_id = ?`).get("req-peer-0001") as { n: number };
    expect(Number(count.n)).toBe(1);
    const rec = service.listRecords(20).find((item) => item.requestId === "req-peer-0001");
    expect(rec?.deliveryCount).toBe(1);
    expect(rec?.mode).toBe("sent_to_peer");
    expect(rec?.receiptMessage).toContain("分镜师老白");
  });

  it("to_session default: placed_in_draft, promptSession 0 calls, draft text persisted with provenance", () => {
    const db = freshDb();
    const promptSession = vi.fn();
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z", promptSession });
    const res = service.submit({
      kind: "to_session",
      targetSessionUid: "sess_storyboard",
      text: "开场黑场太长，前 2 秒要见人物眼睛。",
      note: "请照这句改",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      requestId: "req-draft-0001",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("placed_in_draft");
    expect(res.data.draftText).toContain("> 转发自「言纹 · 第 3 集」/ 会话「编剧工作台」（2026-12-25 10:00）：");
    expect(res.data.draftText).toContain("开场黑场太长，前 2 秒要见人物眼睛。");
    expect(res.data.draftText).toContain("查看来源：superfish://session/sess_writer");
    expect(res.data.targetSessionUid).toBe("sess_storyboard");
    expect(res.data.openSessionUrl).toContain("sess_storyboard");
    expect(promptSession).toHaveBeenCalledTimes(0);
    const draft = db.prepare(`SELECT draft_text FROM sf_forward_drafts WHERE target_session_uid = ?`).get("sess_storyboard") as { draft_text: string };
    expect(draft.draft_text).toBe(res.data.draftText);

    const immediate = service.submit({
      kind: "to_session",
      targetSessionUid: "sess_storyboard",
      text: "立即发送这句。",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      immediateSend: true,
      requestId: "req-draft-0002",
    });
    expect(immediate.ok).toBe(true);
    if (!immediate.ok) return;
    expect(immediate.data.mode).toBe("sent_to_session");
    expect(promptSession).toHaveBeenCalledTimes(1);
    const rec = service.listRecords(20).find((item) => item.requestId === "req-draft-0002");
    expect(rec?.deliveryCount).toBe(1);
  });

  it("cross_tool: copyMarkdown carries readable project/session names and has no bare-UUID title", () => {
    const db = freshDb();
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const res = service.submit({
      kind: "cross_tool",
      text: "这一段讲的是牌匾镜头的修改意见。",
      note: "发给外部协作者看看",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      requestId: "req-card-0001",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("copy_card");
    const md = res.data.copyMarkdown ?? "";
    expect(md).toContain("转发来源：项目《言纹 · 第 3 集》 · 会话《编剧工作台》 · 时间 2026-12-25 10:00");
    expect(md).toContain("转发背景/附言：发给外部协作者看看");
    expect(md).toContain("核心内容");
    expect(md).toContain("相关上下文/来源跳转");
    expect(md).toContain("superfish://session/sess_writer");
    expect(md).not.toMatch(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
    expect(md.split("\n")[0]).not.toContain("sess_writer");
  });

  it("POST /forward requires owner, dedupes, and GET /forward-records returns the persisted record", async () => {
    const db = freshDb();
    const backend = newBackend(db);
    const denied = await call(backend, "POST", "/superfish/api/v3/forward", {
      kind: "cross_tool",
      text: "x",
      sourceLabel: "编剧工作台",
      requestId: "req-denied-0001",
    }, VIEWER);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");

    const body = { kind: "cross_tool", text: "测试转达内容", sourceLabel: "编剧工作台", requestId: "req-api-0001" };
    const first = await call(backend, "POST", "/superfish/api/v3/forward", body, OWNER);
    expect(first.status).toBe(200);
    expect(first.body.data.deduplicated).toBe(false);
    const second = await call(backend, "POST", "/superfish/api/v3/forward", body, OWNER);
    expect(second.body.data.deduplicated).toBe(true);
    const records = await call(backend, "GET", "/superfish/api/v3/forward-records?limit=20");
    expect(records.status).toBe(200);
    expect(records.body.data.items.some((item: any) => item.requestId === "req-api-0001")).toBe(true);
    expect(records.body.data.items.filter((item: any) => item.requestId === "req-api-0001").length).toBe(1);
  });

  it("to_peer without deliverPeer: honest draft fallback (delivery_count 0, not sent_to_peer, receipt never says 已发送/已发给)", () => {
    const db = freshDb();
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const res = service.submit({
      kind: "to_peer",
      targetBotId: "bot_storyboard",
      text: "未接入投递端口时这段话只保存为草稿。",
      note: "先存草稿",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      requestId: "req-peer-noport-0001",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("placed_in_draft");
    expect(res.data.mode).not.toBe("sent_to_peer");
    expect(res.data.receiptMessage).toContain("尚未接入真实会话投递");
    expect(res.data.receiptMessage).toContain("未发送给伙伴");
    expect(res.data.receiptMessage).not.toMatch(/已发送|已发给/);
    expect(res.data.draftText).toContain("未接入投递端口时这段话只保存为草稿。");
    const rec = service.getRecord(res.data.forwardId);
    expect(rec?.deliveryCount).toBe(0);
    expect(rec?.mode).toBe("placed_in_draft");
    expect(rec?.draftText).toContain("未接入投递端口时这段话只保存为草稿。");
    const row = db
      .prepare(`SELECT mode, delivery_count, receipt_message, draft_text FROM sf_forward_records WHERE forward_id = ?`)
      .get(res.data.forwardId) as { mode: string; delivery_count: number; receipt_message: string; draft_text: string | null };
    expect(Number(row.delivery_count)).toBe(0);
    expect(row.mode).toBe("placed_in_draft");
    expect(row.receipt_message).not.toMatch(/已发送|已发给/);
    expect(row.draft_text).toContain("未接入投递端口时这段话只保存为草稿。");
  });

  it("to_session immediateSend without promptSession: honest draft fallback persisted to sf_forward_drafts, delivery_count 0", () => {
    const db = freshDb();
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const res = service.submit({
      kind: "to_session",
      targetSessionUid: "sess_storyboard",
      text: "立即发送这句但实际没有会话投递端口。",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      immediateSend: true,
      requestId: "req-session-noport-0001",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("placed_in_draft");
    expect(res.data.mode).not.toBe("sent_to_session");
    expect(res.data.receiptMessage).toContain("尚未接入真实会话投递");
    expect(res.data.receiptMessage).toContain("未发送给会话");
    expect(res.data.receiptMessage).not.toMatch(/已发送|已发给/);
    expect(res.data.draftText).toContain("立即发送这句但实际没有会话投递端口。");
    const rec = service.getRecord(res.data.forwardId);
    expect(rec?.deliveryCount).toBe(0);
    expect(rec?.mode).toBe("placed_in_draft");
    const draft = db
      .prepare(`SELECT draft_text FROM sf_forward_drafts WHERE target_session_uid = ?`)
      .get("sess_storyboard") as { draft_text: string } | undefined;
    expect(draft?.draft_text).toBe(res.data.draftText);
    const row = db
      .prepare(`SELECT mode, delivery_count, receipt_message FROM sf_forward_records WHERE forward_id = ?`)
      .get(res.data.forwardId) as { mode: string; delivery_count: number; receipt_message: string };
    expect(Number(row.delivery_count)).toBe(0);
    expect(row.mode).toBe("placed_in_draft");
    expect(row.receipt_message).not.toMatch(/已发送|已发给/);
  });

  it("to_peer when deliverPeer throws: keeps draft, delivery_count 0, honest failure receipt", () => {
    const db = freshDb();
    const deliverPeer = vi.fn(() => {
      throw new Error("peer transport down");
    });
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z", deliverPeer });
    const res = service.submit({
      kind: "to_peer",
      targetBotId: "bot_storyboard",
      text: "端口抛错时也不能丢内容。",
      sourceLabel: "编剧工作台",
      requestId: "req-peer-throw-0001",
    });
    expect(deliverPeer).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("placed_in_draft");
    expect(res.data.receiptMessage).toBe("投递未完成，已保留草稿");
    expect(res.data.receiptMessage).not.toMatch(/已发送|已发给/);
    expect(res.data.draftText).toContain("端口抛错时也不能丢内容。");
    const rec = service.getRecord(res.data.forwardId);
    expect(rec?.deliveryCount).toBe(0);
    const row = db
      .prepare(`SELECT mode, delivery_count, draft_text FROM sf_forward_records WHERE forward_id = ?`)
      .get(res.data.forwardId) as { mode: string; delivery_count: number; draft_text: string | null };
    expect(row.mode).toBe("placed_in_draft");
    expect(Number(row.delivery_count)).toBe(0);
    expect(row.draft_text).toContain("端口抛错时也不能丢内容。");
  });

  it("to_session immediateSend when promptSession throws: draft kept in record and draft box, delivery_count 0, honest failure receipt", () => {
    const db = freshDb();
    const promptSession = vi.fn(() => {
      throw new Error("session inbox down");
    });
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z", promptSession });
    const res = service.submit({
      kind: "to_session",
      targetSessionUid: "sess_storyboard",
      text: "立即发送抛错也要保留草稿。",
      sourceLabel: "编剧工作台",
      sourceSessionUid: "sess_writer",
      immediateSend: true,
      requestId: "req-session-throw-0001",
    });
    expect(promptSession).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.mode).toBe("placed_in_draft");
    expect(res.data.mode).not.toBe("sent_to_session");
    expect(res.data.receiptMessage).toBe("投递未完成，已保留草稿");
    expect(res.data.receiptMessage).not.toMatch(/已发送|已发给/);
    expect(res.data.draftText).toContain("立即发送抛错也要保留草稿。");
    const rec = service.getRecord(res.data.forwardId);
    expect(rec?.deliveryCount).toBe(0);
    const draft = db
      .prepare(`SELECT draft_text FROM sf_forward_drafts WHERE target_session_uid = ?`)
      .get("sess_storyboard") as { draft_text: string } | undefined;
    expect(draft?.draft_text).toContain("立即发送抛错也要保留草稿。");
    const row = db
      .prepare(`SELECT mode, delivery_count FROM sf_forward_records WHERE forward_id = ?`)
      .get(res.data.forwardId) as { mode: string; delivery_count: number };
    expect(row.mode).toBe("placed_in_draft");
    expect(Number(row.delivery_count)).toBe(0);
  });

  it("failed delivery stays idempotent: same requestId retry returns the honest draft record without calling the port again", () => {
    const db = freshDb();
    const deliverPeer = vi.fn(() => {
      throw new Error("down");
    });
    const service = new ForwardService({ db, now: () => "2026-12-25T10:00:00.000Z", deliverPeer });
    const request = {
      kind: "to_peer" as const,
      targetBotId: "bot_storyboard",
      text: "幂等重试",
      sourceLabel: "编剧工作台",
      requestId: "req-peer-idem-0001",
    };
    const first = service.submit(request);
    const second = service.submit(request);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(second.data.deduplicated).toBe(true);
    expect(second.data.mode).toBe("placed_in_draft");
    expect(deliverPeer).toHaveBeenCalledTimes(1);
    expect(service.getRecord(first.data.forwardId)?.deliveryCount).toBe(0);
  });
});

describe("resolvePresentedRef safety", () => {
  it("parses valid presented/changed refs and rejects hostile forms", () => {
    const good = parsePresentedRefUrl("api/present.open?sessionId=sess_writer&seq=12&index=0");
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.value.kind).toBe("presented");
      expect(good.value.sessionId).toBe("sess_writer");
      expect(good.value.seq).toBe(12);
      expect(good.value.index).toBe(0);
    }
    const changed = parsePresentedRefUrl("/api/changes.open?sessionId=sess_storyboard&seq=3&index=2");
    expect(changed.ok).toBe(true);
    if (changed.ok) expect(changed.value.kind).toBe("changed");

    for (const bad of [
      "javascript:alert(1)",
      "https://evil.example/api/present.open?sessionId=sess_writer&seq=1&index=0",
      "//evil/api/present.open?sessionId=sess_writer&seq=1&index=0",
      "api/present.open?sessionId=..%2F..%2Fetc&seq=1&index=0",
      "api/present.open?sessionId=sess_writer&seq=-1&index=0",
      "api/present.open?sessionId=sess_writer&seq=1&index=abc",
      "api/present.open?sessionId=sess_writer&sessionId=other&seq=1&index=0",
      "api/other.open?sessionId=sess_writer&seq=1&index=0",
    ]) {
      expect(parsePresentedRefUrl(bad).ok).toBe(false);
    }
  });

  it("lookup returns a safe relative path only; traversal or absent file is refused", () => {
    const good = resolvePresentedRef("api/present.open?sessionId=sess_writer&seq=4&index=0", () => [
      { path: "docs/setting.md", description: "设定稿" },
    ]);
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value.path).toBe("docs/setting.md");

    const traversal = resolvePresentedRef("api/present.open?sessionId=sess_writer&seq=4&index=0", () => [
      { path: "../../etc/passwd" },
    ]);
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.code).toBe("PRESENTED_REF_PATH_UNSAFE");

    const absolute = resolvePresentedRef("api/present.open?sessionId=sess_writer&seq=4&index=0", () => [
      { path: "C:\\Windows\\win.ini" },
    ]);
    expect(absolute.ok).toBe(false);

    const missing = resolvePresentedRef("api/present.open?sessionId=sess_writer&seq=4&index=2", () => [
      { path: "docs/setting.md" },
    ]);
    expect(missing.ok).toBe(false);
    expect(isSafePresentedPath("docs/a.md")).toBe(true);
    expect(isSafePresentedPath("/etc/passwd")).toBe(false);
    expect(isSafePresentedPath("a/../b")).toBe(false);
  });
});

describe("registerSample2BackendRoutes wiring", () => {
  it("registers a /superfish/api/v3 prefix handler and cleanup unregisters", async () => {
    const db = freshDb();
    const unregister = vi.fn();
    let captured: any = null;
    const fakeCtx = {
      webServer: {
        register(route: any) {
          captured = route;
          return unregister;
        },
      },
    };
    const dispose = registerSample2BackendRoutes(fakeCtx, { db, now: () => "2026-12-25T10:00:00.000Z" });
    expect(captured).toBeTruthy();
    expect(captured.kind).toBe("prefix");
    expect(captured.path).toBe("/superfish/api/v3");
    expect(typeof captured.handler).toBe("function");
    dispose();
    expect(unregister).toHaveBeenCalledTimes(1);
  });
});

describe("steering panel hop-block demo state", () => {
  it("GET /steering-panel returns the contract counts and hop state; simulate / owner-resume toggle it", async () => {
    const db = freshDb();
    const backend = newBackend(db);
    const initial = await call(backend, "GET", "/superfish/api/v3/steering-panel?projectKey=proj_yanwen_ep3");
    expect(initial.status).toBe(200);
    expect(initial.body.data.unreadCount).toBe(2);
    expect(initial.body.data.todoCount).toBe(5);
    expect(initial.body.data.memberCount).toBe(6);
    expect(initial.body.data.hopBlocked).toBe(false);
    expect(initial.body.data.messages.some((m: any) => m.sourceSessionUid && m.sourceLabel)).toBe(true);
    expect(initial.body.data.messages.some((m: any) => m.kind === "todo")).toBe(true);

    const blocked = await call(backend, "POST", "/superfish/api/v3/steering-panel/simulate-hop-block", { projectKey: "proj_yanwen_ep3" }, OWNER);
    expect(blocked.status).toBe(200);
    const afterBlock = await call(backend, "GET", "/superfish/api/v3/steering-panel?projectKey=proj_yanwen_ep3");
    expect(afterBlock.body.data.hopBlocked).toBe(true);
    const denied = await call(backend, "POST", "/superfish/api/v3/steering-panel/owner-resume", { projectKey: "proj_yanwen_ep3" }, VIEWER);
    expect(denied.status).toBe(403);
    const resumed = await call(backend, "POST", "/superfish/api/v3/steering-panel/owner-resume", { projectKey: "proj_yanwen_ep3" }, OWNER);
    expect(resumed.status).toBe(200);
    const afterResume = await call(backend, "GET", "/superfish/api/v3/steering-panel?projectKey=proj_yanwen_ep3");
    expect(afterResume.body.data.hopBlocked).toBe(false);
  });

  it("handleSample2Api compatibility dispatch works after registerSample2BackendRoutes", async () => {
    const db = freshDb();
    const fakeCtx = { webServer: { register: () => () => {} } };
    const dispose = registerSample2BackendRoutes(fakeCtx, { db, now: () => "2026-12-25T10:00:00.000Z" });
    const captured: any = { status: 0, ok: false, data: null, error: null };
    const rctx: any = {
      method: "GET",
      subpath: "/v3/context-card",
      sp: new URLSearchParams("sessionUid=sess_writer"),
      isOwner: true,
      sendJson(status: number, ok: boolean, data: unknown, error: unknown) {
        captured.status = status;
        captured.ok = ok;
        captured.data = data;
        captured.error = error;
      },
    };
    const handled = await handleSample2Api({} as any, {} as any, rctx);
    expect(handled).toBe(true);
    expect(captured.status).toBe(200);
    expect(captured.data.bot.name).toBe("编剧阿纸");
    dispose();
    expect(await handleSample2Api({} as any, {} as any, rctx)).toBe(false);
  });
});
