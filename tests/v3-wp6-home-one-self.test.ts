/**
 * Sample 3 · WP6 One Self home backend — contract-level evidence.
 *
 * Covers: overview greeting + 3 pinned projects; 4-in-1 inbox allow-once → count 2→1 and
 * row removed; 3 continuous inline chat rounds with an in-place inline grant card and zero
 * temporary sessions; portable bubble two switches (default clean main + searchable history
 * + merge to main); proposed producer evidenceQuote substring check + never auto-activated.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  ensureSelfAndOnboardingSchema,
  seedSample3Preview,
  createSample3RuntimeForRoutes,
  registerSample3AllRoutes,
  routeSample3Request,
} from "../src/host/routes/one-self-routes.ts";
import { createRouteContext } from "../src/host/route-helpers.ts";
import { getOneSelfTempSessionCount } from "../src/storage/onboarding-store.ts";
import type { Sample3Runtime } from "../src/app/one-self/runtime.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function makeClock(start = "2026-12-25T00:00:00.000Z") {
  let ms = Date.parse(start);
  return { now: () => new Date(ms).toISOString(), advance(delta: number) { ms += delta; } };
}

interface Fixture {
  readonly dir: string; readonly db: SqlDatabase; readonly runtime: Sample3Runtime;
  readonly clock: ReturnType<typeof makeClock>;
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "sf3-wp6-oneself-"));
  const db = openSqlite(join(dir, "control.sqlite"));
  ensureMigrations(db, "control");
  ensureSelfAndOnboardingSchema(db);
  seedSample3Preview(db, dir);
  const clock = makeClock();
  const runtime = createSample3RuntimeForRoutes({ db, dataDir: dir, autoStart: false, now: clock.now });
  cleanups.push(() => { try { runtime.dispose(); } catch { /* ignore */ } });
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch { /* ignore */ } });
  return { dir, db, runtime, clock };
}

interface CallResult { status: number; body: any; text: string }

async function callRoute(
  runtime: Sample3Runtime, method: string, pathWithQuery: string, body?: unknown, owner = true,
): Promise<CallResult> {
  const parsed = new URL("http://127.0.0.1" + pathWithQuery);
  const out: CallResult = { status: 0, body: null, text: "" };
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) { out.status = status; void headers; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      out.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { out.body = JSON.parse(out.text); } catch { out.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  const peer = owner
    ? { principal: { kind: "owner", id: "owner-wp6-test" } }
    : { principal: { kind: "pet", id: "pet-wp6-test" } };
  const rctx = createRouteContext({
    req: { method, body } as never,
    res,
    peer,
    method,
    subpath: parsed.pathname,
    seg: parsed.pathname.split("/").filter(Boolean),
    sp: parsed.searchParams,
    isOwner: owner,
    startedMs: Date.now(),
    deps: { engine: {}, outbox: {} } as never,
  });
  const handled = await routeSample3Request(runtime, rctx);
  if (!handled) throw new Error("unhandled sample3 route " + pathWithQuery);
  return out;
}

describe("WP6 One Self home — overview and four-in-one inbox", () => {
  it("overview returns the exact greeting, v3 persona, four-type counts and 3 pinned projects with empty portrait map", async () => {
    const f = makeFixture();
    const r = await callRoute(f.runtime, "GET", "/home/overview");
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    const d = r.body.data;
    expect(d.greeting).toBe("我是超级肥鱼。今天想先看成果，还是跟我聊聊？");
    expect(d.personaVersion).toBe("v3");
    expect(d.onlineLabel).toBe("在线");
    expect(d.inboxCounts).toEqual({ artifact: 2, grant: 2, memory: 3, question: 1 });
    expect(d.pinnedProjects).toHaveLength(3);
    expect(d.pinnedProjects.map((p: any) => p.projectKey)).toEqual(["yanwen-ep3", "superfish-3", "home-renovation"]);
    expect(d.pinnedProjects[0].pendingCount).toBe(2);
    expect(d.pinnedProjects[0].latestArtifactName).toContain("第 3 集 V3 初剪");
    expect(d.portraitAssetMap).toEqual({});
    expect(Array.isArray(d.bodies)).toBe(true);
    expect(d.bodies.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(d)).not.toMatch(/黑\s*发/);
    expect(d.capabilitySummary.mounted).toBeGreaterThan(0);
  });

  it("inbox seed counts are exact; grant detail is human-readable with three no-permanent options; allow-once removes the row and decrements grant 2→1 with audit", async () => {
    const f = makeFixture();
    const all = await callRoute(f.runtime, "GET", "/home/inbox?kind=all");
    expect(all.body.data.counts).toEqual({ artifact: 2, grant: 2, memory: 3, question: 1 });
    expect(all.body.data.items).toHaveLength(8);

    const filtered = await callRoute(f.runtime, "GET", "/home/inbox?kind=grant");
    expect(filtered.body.data.items).toHaveLength(2);
    const grant = filtered.body.data.items[0];
    expect(grant.kind).toBe("grant");
    expect(grant.grantDetail.actionHumanText).toContain("新建文件 海报文案.md");
    expect(grant.grantDetail.reasonText).toContain("给第 3 集写宣传文案");
    expect(grant.grantDetail).toMatchObject({
      actionHumanText: expect.any(String), reasonText: expect.any(String), impactText: expect.any(String),
      targetName: expect.any(String), targetDesc: expect.any(String),
    });
    expect(grant.grantDetail.options.map((o: any) => o.label)).toEqual(["允许这一次", "本会话内同类都允许", "拒绝"]);
    expect(JSON.stringify(grant.grantDetail)).not.toContain("永久");

    // Non-owner is rejected and nothing changes.
    const denied = await callRoute(f.runtime, "POST", "/home/inbox/decide", { itemId: grant.id, action: "allow_once" }, false);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");
    expect((await callRoute(f.runtime, "GET", "/home/inbox?kind=grant")).body.data.items).toHaveLength(2);

    const decided = await callRoute(f.runtime, "POST", "/home/inbox/decide", { itemId: grant.id, action: "allow_once" });
    expect(decided.status).toBe(200);
    expect(decided.body.data.decided).toBe(true);
    expect(decided.body.data.removedId).toBe(grant.id);
    expect(decided.body.data.counts.grant).toBe(1);
    expect(decided.body.data.feedbackText).toBe("已允许，她正在继续");
    const after = await callRoute(f.runtime, "GET", "/home/inbox?kind=grant");
    expect(after.body.data.items.map((x: any) => x.id)).not.toContain(grant.id);
    expect(after.body.data.counts.grant).toBe(1);

    const audit = f.db.prepare("SELECT * FROM sf_os_audit_log WHERE category = 'home_inbox_decide' AND target_id = ?").get(grant.id) as any;
    expect(audit).toBeTruthy();
    expect(audit.action).toBe("allow_once");
    // R1: createRouteContext only brands a genuine Node HTTP exchange; this fake in-process
    // RouteContext is not branded, so readVerifiedOwnerContext() falls back to the standard
    // DSH owner principal id "owner" (no arbitrary self-supplied id is honoured as a human actor).
    expect(audit.actor).toBe("owner");
    expect(audit.on_behalf_of).toBe("human:owner");
    expect(audit.recorded_by).toBe("panel:http");
    expect(String(audit.delegation_ref).length).toBeGreaterThan(0);
  });

  it("inbox allow_session and deny also work and count down", async () => {
    const f = makeFixture();
    const first = (await callRoute(f.runtime, "GET", "/home/inbox?kind=grant")).body.data.items[0];
    const r1 = await callRoute(f.runtime, "POST", "/home/inbox/decide", { itemId: first.id, action: "allow_session" });
    expect(r1.body.data.feedbackText).toBe("已允许，她正在继续");
    const second = (await callRoute(f.runtime, "GET", "/home/inbox?kind=grant")).body.data.items[0];
    const r2 = await callRoute(f.runtime, "POST", "/home/inbox/decide", { itemId: second.id, action: "deny" });
    expect(r2.body.data.counts.grant).toBe(0);
    expect(r2.body.data.feedbackText).not.toBe("已允许，她正在继续");
  });
});

describe("WP6 One Self home — inline chat stays continuous without any temp session", () => {
  it("3 consecutive turns: inline grant card appears in-flow, inline-decide flips it in place to 已允许 · 已执行, history stays continuous, temp session count is 0", async () => {
    const f = makeFixture();
    const t1 = await callRoute(f.runtime, "POST", "/home/chat", { message: "今天想先看看成果" });
    expect(t1.body.data.demoModeLabel).toBe("样板本地演示流（非外部模型调用）");
    expect(t1.body.data.messages.length).toBeGreaterThanOrEqual(2);
    const turn1 = t1.body.data.turnId;
    expect(typeof turn1).toBe("string");

    const t2 = await callRoute(f.runtime, "POST", "/home/chat", { message: "请帮我新建文件 海报文案.md，给第 3 集写宣传文案" });
    const card = t2.body.data.inlineGrantCard;
    expect(card).toBeTruthy();
    expect(card.status).toBe("pending");
    expect(card.statusLabel).toBe("待你确认");
    expect(card.actionHumanText).toContain("海报文案.md");
    expect(card.reasonText).toContain("给第 3 集写宣传文案");
    expect(card.options.length).toBe(3);
    const asked = await callRoute(f.runtime, "GET", "/home/chat?turnId=" + encodeURIComponent(t2.body.data.turnId));
    expect(asked.body.data.inlineGrantCard.cardId).toBe(card.cardId);

    const decided = await callRoute(f.runtime, "POST", "/home/chat/inline-decide", { cardId: card.cardId, action: "allow_once" });
    expect(decided.status).toBe(200);
    expect(decided.body.data.status).toBe("allowed_executed");
    expect(decided.body.data.statusLabel).toBe("已允许 · 已执行");
    const afterDecide = await callRoute(f.runtime, "GET", "/home/chat?turnId=" + encodeURIComponent(t2.body.data.turnId));
    expect(afterDecide.body.data.inlineGrantCard.statusLabel).toBe("已允许 · 已执行");

    const t3 = await callRoute(f.runtime, "POST", "/home/chat", { message: "好，继续吧" });
    const allTexts = t3.body.data.messages.map((m: any) => m.text).join("\n");
    expect(allTexts).toContain("今天想先看看成果");
    expect(allTexts).toContain("请帮我新建文件 海报文案.md，给第 3 集写宣传文案");
    expect(allTexts).toContain("好，继续吧");
    expect(t3.body.data.messages.length).toBeGreaterThanOrEqual(6);
    expect(t3.body.data.turns.length).toBe(3);
    expect(getOneSelfTempSessionCount(f.db)).toBe(0);
  });

  it("the registered prefix handler serves /superfish/api/v3/home/overview for an owner peer", async () => {
    const f = makeFixture();
    const registered: any[] = [];
    const ctx = {
      webServer: { register(route: any) { registered.push(route); return () => {}; } },
    };
    const off = registerSample3AllRoutes(ctx, { db: f.db, dataDir: f.dir, autoStart: false });
    expect(registered).toHaveLength(1);
    expect(registered[0].kind).toBe("prefix");
    expect(registered[0].path).toBe("/superfish/api/v3");
    const out: any = { status: 0, body: null };
    const res: any = {
      writeHead(s: number) { out.status = s; return this; }, setHeader() {}, end(p: any) { out.body = JSON.parse(String(p)); return this; },
      on() { return this; }, once() { return this; }, off() { return this; }, destroyed: false,
    };
    await registered[0].handler({ method: "GET", url: "/superfish/api/v3/home/overview", headers: {} }, res, { principal: { kind: "owner", id: "owner-wp6-test" } });
    expect(out.status).toBe(200);
    expect(out.body.data.greeting).toBe("我是超级肥鱼。今天想先看成果，还是跟我聊聊？");
    off();
  });
});

describe("WP6 One Self home — portable short chat and its two independent switches", () => {
  it("default keepMainChatClean keeps portable chatter out of main chat; history searchable; sourceLink answer; merge writes a portable summary into main", async () => {
    const f = makeFixture();
    const before = await callRoute(f.runtime, "GET", "/home/chat");
    const beforeCount = before.body.data.messages.length;

    const sent = await callRoute(f.runtime, "POST", "/home/companion-bubble/send", { text: "刚才第 3 集那张海报谁在做？" });
    expect(sent.status).toBe(200);
    expect(sent.body.data.reply).toContain("海报设计师阿蓝");
    expect(sent.body.data.sourceLink.label).toBeTruthy();
    expect(sent.body.data.sourceLink.jumpUrl).toContain("/superfish/v3/");
    expect(sent.body.data.recorded).toBe(true);

    const mid = await callRoute(f.runtime, "GET", "/home/chat");
    expect(mid.body.data.messages.length).toBe(beforeCount); // default: not mixed into main chat
    expect(JSON.stringify(mid.body.data)).not.toContain("刚才第 3 集那张海报谁在做");

    const hist = await callRoute(f.runtime, "GET", "/home/portable-history?q=" + encodeURIComponent("海报"));
    expect(hist.body.data.total).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(hist.body.data.items)).toContain("海报设计师阿蓝");

    const merged = await callRoute(f.runtime, "POST", "/home/portable-history/merge-to-main", {});
    expect(merged.body.data.merged).toBe(true);
    expect(merged.body.data.mergedCount).toBeGreaterThanOrEqual(2);
    const after = await callRoute(f.runtime, "GET", "/home/chat");
    const summaryMsg = after.body.data.messages.find((m: any) => m.kind === "portable_summary");
    expect(summaryMsg).toBeTruthy();
    expect(summaryMsg.text).toContain("随身摘要");
    expect(summaryMsg.text).toContain("海报设计师阿蓝");
    const hist2 = await callRoute(f.runtime, "GET", "/home/portable-history?q=" + encodeURIComponent("海报"));
    expect(hist2.body.data.items.every((x: any) => x.mergedToMain === true || x.role === "assistant")).toBe(true);
  });

  it("switch ① off merges portable content into main; switch ② off keeps no persisted record (ephemeral); defaults are both on", async () => {
    const f = makeFixture();
    const view = await callRoute(f.runtime, "GET", "/home/companion-bubble");
    expect(view.body.data.settings).toEqual({ keepMainChatClean: true, recordToMemory: true });

    await callRoute(f.runtime, "POST", "/home/companion-bubble/settings", { keepMainChatClean: false });
    const s1 = await callRoute(f.runtime, "POST", "/home/companion-bubble/send", { text: "这条会并入主页的随身话" });
    expect(s1.body.data.autoMergedToMain).toBe(true);
    const main = await callRoute(f.runtime, "GET", "/home/chat");
    expect(JSON.stringify(main.body.data.messages)).toContain("这条会并入主页的随身话");

    await callRoute(f.runtime, "POST", "/home/companion-bubble/settings", { keepMainChatClean: true, recordToMemory: false });
    const s2 = await callRoute(f.runtime, "POST", "/home/companion-bubble/send", { text: "这一条不留档 unique-xyz-77" });
    expect(s2.body.data.recorded).toBe(false);
    expect(s2.body.data.ephemeral).toBe(true);
    const hist = await callRoute(f.runtime, "GET", "/home/portable-history?q=" + encodeURIComponent("unique-xyz-77"));
    expect(hist.body.data.total).toBe(0);
  });
});

describe("WP6 One Self home — proposed producers never auto-activate", () => {
  it("reflect rejects an evidenceQuote that is not a real substring of the user's message (EVIDENCE_QUOTE_MISMATCH) and creates a proposed proposal for a true quote", async () => {
    const f = makeFixture();
    await callRoute(f.runtime, "POST", "/home/chat", { message: "今天天气不错，先随便聊聊" });
    const bad = await callRoute(f.runtime, "POST", "/home/producers/reflect", { quote: "这句话我没说过" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("EVIDENCE_QUOTE_MISMATCH");
    expect((await callRoute(f.runtime, "GET", "/home/producers")).body.data.items).toHaveLength(0);

    const good = await callRoute(f.runtime, "POST", "/home/producers/reflect", { quote: "今天天气不错" });
    expect(good.status).toBe(200);
    expect(good.body.data.status).toBe("proposed");
    expect(good.body.data.evidenceQuote).toBe("今天天气不错");
    expect(good.body.data.habitText).toBe("派活前先给 3 行摘要");
  });

  it("chat phrase triggers a proposed proposal; after 120s of simulated clock and repeated reads it is still proposed — only an explicit owner decision can adopt it", async () => {
    const f = makeFixture();
    const reply = await callRoute(f.runtime, "POST", "/home/chat", { message: "以后我给你派活都先给我一个 3 行摘要" });
    expect(reply.body.data.proposalId).toBeTruthy();
    const proposalId = reply.body.data.proposalId;

    f.clock.advance(120_000);
    for (let i = 0; i < 3; i++) {
      const list = await callRoute(f.runtime, "GET", "/home/producers");
      const p = list.body.data.items.find((x: any) => x.proposalId === proposalId);
      expect(p.status).toBe("proposed");
      expect(p.evidenceQuote).toBe("以后我给你派活都先给我一个 3 行摘要");
    }
    const guard = await callRoute(f.runtime, "POST", "/home/producers/decide", { proposalId, action: "adopt" }, false);
    expect(guard.status).toBe(403);
    expect((await callRoute(f.runtime, "GET", "/home/producers")).body.data.items[0].status).toBe("proposed");

    const adopted = await callRoute(f.runtime, "POST", "/home/producers/decide", { proposalId, action: "adopt" });
    expect(adopted.status).toBe(200);
    expect(adopted.body.data.status).toBe("adopted");
    expect(adopted.body.data.decidedAt).toBeTruthy();
  });

  it("portrait manifest defaults to an empty asset list (owner-created art optional, placeholder handled by the component)", async () => {
    const f = makeFixture();
    const r = await callRoute(f.runtime, "GET", "/home/portrait-manifest");
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ assets: [] });
  });
});
