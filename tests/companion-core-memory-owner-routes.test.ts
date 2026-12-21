/**
 * Phase2 P2 owner core-memory API tests: real temporary SQLite, real stores/service, real panel
 * handler + fake owner/pet peers. Covers GET snapshot/pagination, owner create/replace/retire,
 * proposal approve/reject via one-time capabilities, auth/disabled/no-leak and host wiring.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionActionCapabilityStore } from "../src/storage/companion-action-store.ts";
import {
  COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS,
  CompanionCoreMemoryService,
  companionCoreMemoryErrorMessage,
  type CompanionCoreMemoryEntryView,
  type CompanionCoreMemorySnapshot,
  type IssuedCompanionCoreMemoryCapability,
} from "../src/app/companion-core-memory-service.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { tryHandleCompanionCoreMemoryRoutes } from "../src/host/routes/companion-core-memory-routes.ts";
import type { RouteContext, WebServerPeerLike } from "../src/host/route-helpers.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import type { DomainResult } from "../src/domain/types.ts";

const OWNER = "owner";
const P = "/superfish/api/companion/core-memory";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-core-owner-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = "2026-12-21T00:00:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    advanceSeconds(seconds: number): void { ms += seconds * 1000; },
  };
}
type Clock = ReturnType<typeof makeClock>;

interface Fixture {
  readonly dir: string;
  readonly db: SqlDatabase;
  readonly clock: Clock;
  readonly coreStore: CompanionCoreMemoryStore;
  readonly actionStore: CompanionActionCapabilityStore;
  readonly service: CompanionCoreMemoryService;
  readonly handler: PanelRequestHandler;
}

function panelFor(service: CompanionCoreMemoryService | undefined, allowLocal = false): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionCoreMemoryService: service } : {}),
    allowUnauthenticatedLocalOwner: allowLocal,
  } as never);
}

function openFixture(tag = "svc"): Fixture {
  const dir = tempDir(tag);
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => db.close());
  const clock = makeClock();
  const coreStore = new CompanionCoreMemoryStore(db, { ownerId: OWNER, now: clock.now });
  const actionStore = new CompanionActionCapabilityStore(db, { ownerId: OWNER, now: clock.now });
  const service = new CompanionCoreMemoryService({ coreStore, actionStore, ownerId: OWNER });
  return { dir, db, clock, coreStore, actionStore, service, handler: panelFor(service, false) };
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function rowCount(f: Fixture, table: string): number {
  const row = f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return Number(row?.n ?? 0);
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = {
    method,
    url,
    headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function api(f: Fixture, method: string, path: string, body?: unknown, peer: WebServerPeerLike | undefined = OWNER_PEER): Promise<PanelResponse> {
  return invokePanel(f.handler, peer, method, `${P}${path}`, body);
}

async function createOk(f: Fixture, text: string, category = "preference", sourceRefs?: string[]): Promise<CompanionCoreMemoryEntryView> {
  f.clock.advanceSeconds(1);
  const res = await api(f, "POST", "/owner/create", {
    category, text, ...(sourceRefs !== undefined ? { sourceRefs } : {}),
  });
  expect(res.status).toBe(201);
  expect(res.body.ok).toBe(true);
  return res.body.data as CompanionCoreMemoryEntryView;
}

function propose(f: Fixture, text: string, category = "preference"): CompanionCoreMemoryEntryView {
  f.clock.advanceSeconds(1);
  return okData(f.coreStore.proposeFromCompanion({ text, category })) as CompanionCoreMemoryEntryView;
}

async function snapshot(f: Fixture, query = ""): Promise<CompanionCoreMemorySnapshot> {
  const res = await api(f, "GET", query);
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  expect(res.headers["cache-control"]).toContain("no-store");
  return res.body.data as CompanionCoreMemorySnapshot;
}

async function issueOk(f: Fixture, body: Record<string, unknown>): Promise<{ res: PanelResponse; cap: IssuedCompanionCoreMemoryCapability }> {
  const res = await api(f, "POST", "/capabilities/issue", body);
  expect(res.status).toBe(200);
  expect(res.body.ok).toBe(true);
  return { res, cap: res.body.data as IssuedCompanionCoreMemoryCapability };
}

function actBody(cap: IssuedCompanionCoreMemoryCapability, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    capabilityToken: cap.token,
    action: cap.action,
    targetId: cap.target.id,
    targetRevision: cap.target.revision,
    ...extra,
  };
}

// ── GET snapshot ─────────────────────────────────────────────────────────────────────────────
describe("GET /companion/core-memory — safe snapshot, pagination and validation", () => {
  it("C01: fresh owner GET returns empty active/pending/history, quotas, binding, no-store/nosniff and no token fields", async () => {
    const f = openFixture("empty");
    const res = await api(f, "GET", "");
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    const snap = res.body.data as CompanionCoreMemorySnapshot;
    expect(snap.active).toEqual([]);
    expect(snap.pending).toEqual([]);
    expect(snap.history).toEqual([]);
    expect(snap.historyPage).toEqual({ limit: 50, offset: 0, total: 0, hasMore: false });
    expect(snap.binding).toMatchObject({ ownerId: OWNER, companionId: "companion_model" });
    expect(snap.binding.boundAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(snap.limits).toMatchObject({
      textMaxChars: 500, maxActiveEntries: 32, maxActiveTextChars: 6000, maxPendingProposals: 16,
      maxSourceRefs: 8, maxSourceRefChars: 160, maxDecisionNoteChars: 500, maxHistoryPageSize: 100,
      used: { activeEntries: 0, activeChars: 0, pendingProposals: 0 },
    });
    expect(res.text).not.toMatch(/cac1_|token_hash|capabilityToken|tokenSalt|createdAt"?:.*ownerId/);
    expect(res.text).not.toContain("cac_");
  });

  it("C02: active/pending/history are separate; history is terminal-only, newest first, paginated by limit/offset with total", async () => {
    const f = openFixture("page");
    const a = await createOk(f, "偏好甲：先给结论。", "preference");
    const b = await createOk(f, "边界乙：不替我做决定。", "boundary");
    const c = await createOk(f, "约定丙：周末不催进度。", "agreement");
    const p = propose(f, "她提议：早上先看项目日报。", "owner");
    f.clock.advanceSeconds(1);
    const retiredB = await api(f, "POST", "/owner/retire", { id: b.id, note: "调整边界" });
    expect(retiredB.status).toBe(200);
    f.clock.advanceSeconds(1);
    const retiredC = await api(f, "POST", "/owner/retire", { id: c.id });
    expect(retiredC.status).toBe(200);

    const all = await snapshot(f);
    expect(all.active.map((e) => e.id)).toEqual([a.id]);
    expect(all.pending.map((e) => e.id)).toEqual([p.id]);
    expect(all.history.map((e) => e.id)).toEqual([c.id, b.id]);
    expect(all.historyPage).toEqual({ limit: 50, offset: 0, total: 2, hasMore: false });
    expect(all.limits.used).toEqual({ activeEntries: 1, activeChars: a.text.length, pendingProposals: 1 });

    const first = await snapshot(f, "?limit=1");
    expect(first.history.map((e) => e.id)).toEqual([c.id]);
    expect(first.historyPage).toEqual({ limit: 1, offset: 0, total: 2, hasMore: true });
    const second = await snapshot(f, "?limit=1&offset=1");
    expect(second.history.map((e) => e.id)).toEqual([b.id]);
    expect(second.historyPage).toEqual({ limit: 1, offset: 1, total: 2, hasMore: false });
    const beyond = await snapshot(f, "?limit=1&offset=2");
    expect(beyond.history).toEqual([]);
    expect(beyond.historyPage).toMatchObject({ total: 2, hasMore: false });
    // Active + pending never leak into terminal history pagination.
    expect([...first.history, ...second.history].map((e) => e.id)).not.toContain(a.id);
    expect([...first.history, ...second.history].map((e) => e.id)).not.toContain(p.id);
  });

  it("C03: GET rejects invalid/unknown/duplicate pagination params with fixed 400 CORE_MEMORY_INVALID and changes nothing", async () => {
    const f = openFixture("query");
    const before = rowCount(f, "sf_companion_core_memory");
    const bad = ["?limit=0", "?limit=101", "?limit=abc", "?limit=1.5", "?limit=-1", "?limit=", "?offset=-1",
      "?offset=abc", "?offset=1000001", "?unknown=1", "?limit=1&limit=2", "?limit=+5", "?limit=01"];
    for (const query of bad) {
      const res = await api(f, "GET", query);
      expect(res.status, query).toBe(400);
      expect(res.body).toMatchObject({ ok: false, error: { code: "CORE_MEMORY_INVALID", message: companionCoreMemoryErrorMessage("CORE_MEMORY_INVALID") } });
      expect(Object.keys(res.body.error).sort()).toEqual(["code", "message"]);
      expect(res.headers["cache-control"]).toContain("no-store");
    }
    expect(rowCount(f, "sf_companion_core_memory")).toBe(before);
    const ok = await snapshot(f, "?limit=100&offset=0");
    expect(ok.historyPage.limit).toBe(100);
  });
});

// ── owner create / replace / retire ───────────────────────────────────────────────────────────
describe("Owner create / replace / retire", () => {
  it("C04: owner create writes an active owner-approved entry (201), listed in active and injected by effectiveForContext", async () => {
    const f = openFixture("create");
    const refs = ["owner:ui-form", "conversation:2026-12-20"];
    const entry = await createOk(f, "回答先给结论，再补必要依据。", "preference", refs);
    expect(entry).toMatchObject({
      category: "preference", text: "回答先给结论，再补必要依据。", sourceRefs: refs,
      authorKind: "owner", proposedBy: OWNER, approvedBy: OWNER, status: "active", version: 1,
      supersedesId: null, decisionNote: null, retiredAt: null,
    });
    expect(entry.activatedAt).toBe(f.clock.now());
    expect(Object.keys(entry)).not.toContain("ownerId");
    const snap = await snapshot(f);
    expect(snap.active).toEqual([entry]);
    expect(snap.pending).toEqual([]);
    expect(snap.history).toEqual([]);
    const chars = [...entry.text].length;
    expect(chars).toBe(14);
    expect(snap.limits.used).toMatchObject({ activeEntries: 1, activeChars: chars });
    expect(f.coreStore.effectiveForContext()).toEqual({
      items: [{
        id: entry.id, version: 1, category: "preference", text: entry.text, sourceRefs: refs,
        approvedBy: OWNER, activatedAt: entry.activatedAt,
      }],
      totalChars: chars,
    });
  });

  it("C05: create rejects body-forged authority fields (403 CORE_MEMORY_FORBIDDEN) and unknown keys (400) with zero rows written", async () => {
    const f = openFixture("forge-create");
    const forged: Array<Record<string, unknown>> = [
      { actor: { kind: "owner", id: OWNER } }, { ownerId: "other" }, { approvedBy: OWNER },
      { approvedBy: null }, { status: "active" }, { authorKind: "owner" }, { proposedBy: OWNER },
      { version: 9 }, { id: "cm_forged" }, { now: "2020-01-01T00:00:00.000Z" }, { decisionNote: "x" },
      { createdAt: "2020-01-01T00:00:00.000Z" }, { retiredAt: null }, { role: "owner" },
    ];
    for (const extra of forged) {
      const res = await api(f, "POST", "/owner/create", { category: "owner", text: "不应写入", ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect(res.body).toMatchObject({ ok: false, error: { code: "CORE_MEMORY_FORBIDDEN", message: companionCoreMemoryErrorMessage("CORE_MEMORY_FORBIDDEN") } });
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.text).not.toContain("不应写入");
    }
    const unknown = await api(f, "POST", "/owner/create", { category: "owner", text: "不应写入", surprise: 1 });
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe("CORE_MEMORY_INVALID");
    expect(rowCount(f, "sf_companion_core_memory")).toBe(0);
    // Service-level non-object bodies are rejected, never coerced.
    expect(f.service.createEntry(null)).toMatchObject({ ok: false, code: "CORE_MEMORY_INVALID" });
    expect(f.service.createEntry([])).toMatchObject({ ok: false, code: "CORE_MEMORY_INVALID" });
    expect(rowCount(f, "sf_companion_core_memory")).toBe(0);
  });

  it("C06: store-authoritative validation rejects empty/oversized/control text, unknown categories and bad sourceRefs; 500 code points is accepted", async () => {
    const f = openFixture("validate");
    const over = "记".repeat(501);
    const badBodies: Array<Record<string, unknown>> = [
      { category: "owner", text: "" }, { category: "owner", text: "   " }, { category: "owner", text: over },
      { category: "owner", text: "第一行\n第二行" }, { category: "owner", text: "含\u0000控制" },
      { category: "owner", text: "方向\u202E覆盖" }, { category: "owner", text: "零宽\u200B字符" },
      { category: "unknown", text: "合法内容" }, { category: "OWNER", text: "合法内容" }, { category: 1, text: "合法内容" },
      { category: "owner", text: "合法内容", sourceRefs: "not-array" },
      { category: "owner", text: "合法内容", sourceRefs: Array.from({ length: 9 }, (_, i) => `ref:${i}`) },
      { category: "owner", text: "合法内容", sourceRefs: ["x".repeat(161)] },
      { category: "owner", text: "合法内容", sourceRefs: [""] }, { category: "owner", text: "合法内容", sourceRefs: [" 带空格 "] },
      { category: "owner", text: "合法内容", sourceRefs: ["双  空格"] }, { category: "owner", text: "合法内容", sourceRefs: [1] },
    ];
    for (const body of badBodies) {
      const res = await api(f, "POST", "/owner/create", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("CORE_MEMORY_INVALID");
      expect(res.text).not.toContain("SQLITE");
    }
    expect(rowCount(f, "sf_companion_core_memory")).toBe(0);
    // Boundary: 500 Unicode code points (500 emoji = 1000 UTF-16 units) is valid.
    const emoji = "🌊".repeat(500);
    expect(emoji.length).toBe(1000);
    const accepted = await createOk(f, emoji, "owner", Array.from({ length: 8 }, (_, i) => `ref:${i}`));
    expect(accepted.text).toBe(emoji);
    expect(accepted.sourceRefs).toHaveLength(8);
  });

  it("C07: active-entry and total-character quotas are enforced without partial retirement; replace still works at the cap", async () => {
    const f = openFixture("quota-count");
    const entries: CompanionCoreMemoryEntryView[] = [];
    for (let i = 0; i < 32; i += 1) entries.push(await createOk(f, `条目${i}：稳定偏好。`, "preference"));
    expect(rowCount(f, "sf_companion_core_memory")).toBe(32);
    f.clock.advanceSeconds(1);
    const over = await api(f, "POST", "/owner/create", { category: "preference", text: "第 33 条不应写入" });
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("CORE_MEMORY_QUOTA_EXCEEDED");
    expect(rowCount(f, "sf_companion_core_memory")).toBe(32);
    // Replacing retires the old row first inside the transaction, so it fits even at 32.
    f.clock.advanceSeconds(1);
    const replaced = await api(f, "POST", "/owner/replace", {
      supersedesId: entries[0]!.id, category: "preference", text: "第 1 条的新版本。",
    });
    expect(replaced.status).toBe(201);
    expect(f.coreStore.listActive()).toHaveLength(32);
    expect(f.coreStore.get(entries[0]!.id)!.status).toBe("retired");

    const g = openFixture("quota-chars");
    const big = "字".repeat(500);
    const prefixes = "甲乙丙丁戊己庚辛壬癸子丑".split("");
    for (let i = 0; i < 12; i += 1) await createOk(g, `${prefixes[i]!}${big.slice(1)}`, "preference");
    expect(g.coreStore.effectiveForContext().totalChars).toBe(6000);
    g.clock.advanceSeconds(1);
    const overs = await api(g, "POST", "/owner/create", { category: "preference", text: "再多一个字" });
    expect(overs.status).toBe(409);
    expect(overs.body.error.code).toBe("CORE_MEMORY_QUOTA_EXCEEDED");
    expect(rowCount(g, "sf_companion_core_memory")).toBe(12);
  });

  it("C08: pending proposals are capped separately (16), counted in limits.used, and never touch the active set", async () => {
    const f = openFixture("quota-pending");
    const a = await createOk(f, "当前生效：先给结论。", "preference");
    for (let i = 0; i < 16; i += 1) propose(f, `她提议${i}：值得长期记住。`, "owner");
    expect(rowCount(f, "sf_companion_core_memory")).toBe(17);
    const snap = await snapshot(f);
    expect(snap.pending).toHaveLength(16);
    expect(snap.active.map((e) => e.id)).toEqual([a.id]);
    expect(snap.limits.used).toEqual({ activeEntries: 1, activeChars: a.text.length, pendingProposals: 16 });
    expect(snap.history).toEqual([]);
    expect(f.coreStore.effectiveForContext().items.map((i) => i.id)).toEqual([a.id]);
  });

  it("C09: replace retires the old active row, inserts the new active row atomically with supersedesId, and keeps the old row in history", async () => {
    const f = openFixture("replace");
    const old = await createOk(f, "偏好旧版：先给结论。", "preference");
    f.clock.advanceSeconds(2);
    const res = await api(f, "POST", "/owner/replace", {
      supersedesId: old.id, category: "preference", text: "偏好新版：先给结论，再给一条依据。", sourceRefs: ["owner:edit"],
    });
    expect(res.status).toBe(201);
    const entry = res.body.data as CompanionCoreMemoryEntryView;
    expect(entry).toMatchObject({
      status: "active", version: 1, supersedesId: old.id, category: "preference", approvedBy: OWNER, authorKind: "owner",
    });
    const retired = f.coreStore.get(old.id)!;
    expect(retired).toMatchObject({ status: "retired", version: 2, retiredAt: f.clock.now() });
    const snap = await snapshot(f);
    expect(snap.active.map((e) => e.id)).toEqual([entry.id]);
    expect(snap.history.map((e) => e.id)).toEqual([old.id]);
    expect(snap.history[0]!.supersedesId).toBeNull();
    expect(snap.limits.used).toMatchObject({ activeEntries: 1, activeChars: [...entry.text].length });
    const effective = f.coreStore.effectiveForContext();
    expect(effective.items.map((i) => i.id)).toEqual([entry.id]);
    expect(effective.items[0]!.text).toBe(entry.text);
    expect(effective.totalChars).toBe([...entry.text].length);
  });

  it("C10: replace rejects missing/non-active targets, missing supersedesId, and forged fields without writing; failed replace leaves state intact", async () => {
    const f = openFixture("replace-bad");
    const a = await createOk(f, "生效条目 A。", "owner");
    const b = await createOk(f, "生效条目 B。", "owner");
    f.clock.advanceSeconds(1);
    const badTarget = await api(f, "POST", "/owner/replace", { supersedesId: "cm_missing", category: "owner", text: "新内容" });
    expect(badTarget.status).toBe(404);
    expect(badTarget.body.error.code).toBe("CORE_MEMORY_NOT_FOUND");
    f.clock.advanceSeconds(1);
    const replaced = await api(f, "POST", "/owner/replace", { supersedesId: a.id, category: "owner", text: "生效条目 A2。" });
    expect(replaced.status).toBe(201);
    const rowsAfterFirst = rowCount(f, "sf_companion_core_memory");
    const versions = { a: f.coreStore.get(a.id)!.version, b: f.coreStore.get(b.id)!.version, a2: replaced.body.data.version as number };
    f.clock.advanceSeconds(1);
    // The retired A (not active) cannot be superseded again.
    const stale = await api(f, "POST", "/owner/replace", { supersedesId: a.id, category: "owner", text: "不应写入的 A3。" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("CORE_MEMORY_CONFLICT");
    const noSupersedes = await api(f, "POST", "/owner/replace", { category: "owner", text: "缺少被替换条目" });
    expect(noSupersedes.status).toBe(400);
    const forged = await api(f, "POST", "/owner/replace", { supersedesId: b.id, category: "owner", text: "伪造字段", approvedBy: "someone" });
    expect(forged.status).toBe(403);
    expect(forged.body.error.code).toBe("CORE_MEMORY_FORBIDDEN");
    expect(rowCount(f, "sf_companion_core_memory")).toBe(rowsAfterFirst);
    expect(f.coreStore.get(a.id)!.version).toBe(versions.a);
    expect(f.coreStore.get(b.id)!.version).toBe(versions.b);
    expect(f.coreStore.get(replaced.body.data.id)!.version).toBe(versions.a2);
    expect(f.coreStore.listActive().map((e) => e.id)).toEqual([b.id, replaced.body.data.id]);
  });

  it("C11: retire moves active to retired with optional note; repeat retire conflicts without changing version; missing/pending targets are rejected", async () => {
    const f = openFixture("retire");
    const a = await createOk(f, "待退役：每早先看项目日报。", "preference");
    const b = await createOk(f, "保留：回答先给结论。", "preference");
    const p = propose(f, "她提议：周末不催进度。", "agreement");
    f.clock.advanceSeconds(2);
    const res = await api(f, "POST", "/owner/retire", { id: a.id, note: "不再需要这条偏好" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: a.id, status: "retired", version: 2, decisionNote: "不再需要这条偏好", retiredAt: f.clock.now(),
    });
    const after = await snapshot(f);
    expect(after.active.map((e) => e.id)).toEqual([b.id]);
    expect(after.pending.map((e) => e.id)).toEqual([p.id]);
    expect(after.history.map((e) => e.id)).toEqual([a.id]);
    expect(f.coreStore.effectiveForContext().items.map((i) => i.id)).toEqual([b.id]);

    const repeat = await api(f, "POST", "/owner/retire", { id: a.id, note: "再来一次" });
    expect(repeat.status).toBe(409);
    expect(repeat.body.error.code).toBe("CORE_MEMORY_CONFLICT");
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "retired", version: 2, decisionNote: "不再需要这条偏好" });
    const missing = await api(f, "POST", "/owner/retire", { id: "cm_missing" });
    expect(missing.status).toBe(404);
    const pending = await api(f, "POST", "/owner/retire", { id: p.id });
    expect(pending.status).toBe(409);
    expect(f.coreStore.get(p.id)!.status).toBe("proposed");
  });

  it("C12: retire rejects forged fields, invalid notes and malformed bodies without touching active state", async () => {
    const f = openFixture("retire-bad");
    const a = await createOk(f, "必须保持生效。", "boundary");
    for (const extra of [{ status: "retired" }, { approvedBy: OWNER }, { actor: "owner" }, { version: 5 }, { retiredAt: "2020-01-01T00:00:00.000Z" }]) {
      const res = await api(f, "POST", "/owner/retire", { id: a.id, ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(403);
      expect(res.body.error.code).toBe("CORE_MEMORY_FORBIDDEN");
    }
    const longNote = await api(f, "POST", "/owner/retire", { id: a.id, note: "长".repeat(501) });
    expect(longNote.status).toBe(400);
    const badNote = await api(f, "POST", "/owner/retire", { id: a.id, note: 42 });
    expect(badNote.status).toBe(400);
    const noId = await api(f, "POST", "/owner/retire", { note: "没有 id" });
    expect(noId.status).toBe(400);
    const unknown = await api(f, "POST", "/owner/retire", { id: a.id, surprise: true });
    expect(unknown.status).toBe(400);
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "active", version: 1, decisionNote: null, retiredAt: null });
    expect(f.coreStore.listActive().map((e) => e.id)).toEqual([a.id]);
  });
});

// ── proposal review via one-time capabilities ────────────────────────────────────────────────
describe("Companion proposals — one-time owner capability review", () => {
  it("C13: a pending companion_model proposal is listed in pending only, carries approval metadata null, and is absent from effective context", async () => {
    const f = openFixture("pending");
    const active = await createOk(f, "当前生效：先给结论。", "preference");
    const p = propose(f, "她提议：周末不催进度。", "agreement");
    expect(p).toMatchObject({ status: "proposed", authorKind: "companion_model", approvedBy: null, activatedAt: null, version: 1, supersedesId: null });
    expect(p.proposedBy).not.toBe(OWNER);
    const snap = await snapshot(f);
    expect(snap.active.map((e) => e.id)).toEqual([active.id]);
    expect(snap.pending).toMatchObject([{ id: p.id, status: "proposed", category: "agreement", text: p.text, approvedBy: null }]);
    expect(snap.history).toEqual([]);
    expect(snap.limits.used.pendingProposals).toBe(1);
    expect(f.coreStore.effectiveForContext().items.map((i) => i.id)).toEqual([active.id]);
  });

  it("C14: approve works end-to-end via issue→act; entry becomes active/owned-approved, token is single-use and never leaks into GET or act", async () => {
    const f = openFixture("approve");
    expect([...COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS]).toEqual(["proposal.confirm", "proposal.dismiss"]);
    const p = propose(f, "她提议：回答先给结论。", "preference");
    const snapBefore = await snapshot(f);
    expect(snapBefore.pending.map((e) => e.id)).toEqual([p.id]);

    const issuedRes = await api(f, "POST", "/capabilities/issue", {
      action: "proposal.confirm", targetId: p.id, targetRevision: p.version,
    });
    expect(issuedRes.status).toBe(200);
    expect(issuedRes.headers["cache-control"]).toContain("no-store");
    const cap = issuedRes.body.data as IssuedCompanionCoreMemoryCapability;
    expect(cap.token).toMatch(/^cac1_/);
    expect(cap.action).toBe("proposal.confirm");
    expect(cap.target.kind).toBe("proposal");
    expect(cap.target.id).toBe(p.id);
    expect(typeof cap.target.revision).toBe("string");
    expect(cap.target.revision.length).toBeLessThanOrEqual(128);
    expect(cap.expiresAt).toBe(new Date(Date.parse(f.clock.now()) + 120_000).toISOString());
    expect(cap.target.revision).not.toContain(cap.token);
    const hash = sha256Hex(cap.token);
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(1);

    const actedRes = await api(f, "POST", "/capabilities/act", actBody(cap));
    expect(actedRes.status).toBe(200);
    expect(actedRes.headers["cache-control"]).toContain("no-store");
    const acted = actedRes.body.data;
    expect(acted.capabilityId).toBe(cap.capabilityId);
    expect(acted.action).toBe("proposal.confirm");
    expect(acted.entry).toMatchObject({
      id: p.id, status: "active", version: 2, approvedBy: OWNER, activatedAt: f.clock.now(),
      authorKind: "companion_model", proposedBy: p.proposedBy, supersedesId: null,
    });
    expect(actedRes.text).not.toContain(cap.token);
    expect(actedRes.text).not.toContain(hash);

    const after = await snapshot(f);
    expect(after.pending).toEqual([]);
    expect(after.active.map((e) => e.id)).toEqual([p.id]);
    expect(after.history).toEqual([]);
    expect(f.coreStore.effectiveForContext().items[0]).toMatchObject({ id: p.id, version: 2, approvedBy: OWNER });
    const rawSnap = await api(f, "GET", "");
    expect(rawSnap.text).not.toContain(cap.token);
    expect(rawSnap.text).not.toContain(hash);
    expect(rawSnap.text).not.toMatch(/token_hash|capabilityToken|tokenSalt/);

    const replay = await api(f, "POST", "/capabilities/act", actBody(cap));
    expect(replay.status).toBe(410);
    expect(replay.body.error.code).toBe("CAPABILITY_ALREADY_USED");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "active", version: 2 });
    expect(f.actionStore.get(cap.capabilityId)!.status).toBe("consumed");
  });

  it("C15: approving with supersedesId atomically retires the chosen active entry; replace target must be active and is bound at issue time", async () => {
    const f = openFixture("approve-replace");
    const old = await createOk(f, "旧偏好：每次回答先寒暄。", "preference");
    const keep = await createOk(f, "保留：回答先给结论。", "preference");
    const p = propose(f, "她提议的新偏好：回答先给结论，不寒暄。", "preference");
    f.clock.advanceSeconds(2);
    const { res, cap } = await issueOk(f, {
      action: "proposal.confirm", targetId: p.id, targetRevision: p.version, supersedesId: old.id,
    });
    expect(res.text).toContain(cap.token);
    const actedRes = await api(f, "POST", "/capabilities/act", actBody(cap, { supersedesId: old.id }));
    expect(actedRes.status).toBe(200);
    expect(actedRes.body.data.entry).toMatchObject({
      id: p.id, status: "active", version: 2, supersedesId: old.id, approvedBy: OWNER,
    });
    expect(f.coreStore.get(old.id)).toMatchObject({ status: "retired", version: 2, retiredAt: f.clock.now() });
    const after = await snapshot(f);
    expect(after.active.map((e) => e.id)).toEqual([keep.id, p.id]);
    expect(after.history.map((e) => e.id)).toEqual([old.id]);
    expect(f.coreStore.effectiveForContext().items.map((i) => i.id)).toEqual([keep.id, p.id]);

    // Issue-time validation: retired target -> conflict, missing target -> not found, dismiss with supersedes -> invalid.
    const p2 = propose(f, "第二条提议：周末不催进度。", "agreement");
    const retiredTarget = await api(f, "POST", "/capabilities/issue", {
      action: "proposal.confirm", targetId: p2.id, targetRevision: p2.version, supersedesId: old.id,
    });
    expect(retiredTarget.status).toBe(409);
    const missingTarget = await api(f, "POST", "/capabilities/issue", {
      action: "proposal.confirm", targetId: p2.id, targetRevision: p2.version, supersedesId: "cm_missing",
    });
    expect(missingTarget.status).toBe(404);
    const dismissReplace = await api(f, "POST", "/capabilities/issue", {
      action: "proposal.dismiss", targetId: p2.id, targetRevision: p2.version, supersedesId: keep.id,
    });
    expect(dismissReplace.status).toBe(400);
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(1);
    expect(f.coreStore.get(p2.id)!.status).toBe("proposed");
  });

  it("C16: reject via proposal.dismiss records the note, leaves active entries untouched, and keeps the rejected row in read-only history", async () => {
    const f = openFixture("reject");
    const active = await createOk(f, "当前生效：先给结论。", "preference");
    const p = propose(f, "她提议：以后都叫我老板。", "relationship");
    f.clock.advanceSeconds(1);
    const { cap } = await issueOk(f, { action: "proposal.dismiss", targetId: p.id, targetRevision: p.version });
    const actedRes = await api(f, "POST", "/capabilities/act", actBody(cap, { note: "这个称呼不合适" }));
    expect(actedRes.status).toBe(200);
    expect(actedRes.body.data.entry).toMatchObject({
      id: p.id, status: "rejected", version: 2, approvedBy: null, activatedAt: null, decisionNote: "这个称呼不合适",
    });
    const after = await snapshot(f);
    expect(after.pending).toEqual([]);
    expect(after.active.map((e) => e.id)).toEqual([active.id]);
    expect(after.history.map((e) => e.id)).toEqual([p.id]);
    expect(after.history[0]).toMatchObject({ status: "rejected", decisionNote: "这个称呼不合适" });
    expect(f.coreStore.effectiveForContext().items.map((i) => i.id)).toEqual([active.id]);
    expect(f.actionStore.get(cap.capabilityId)!.status).toBe("consumed");
    const replay = await api(f, "POST", "/capabilities/act", actBody(cap, { note: "这个称呼不合适" }));
    expect(replay.status).toBe(410);
    expect(replay.body.error.code).toBe("CAPABILITY_ALREADY_USED");
  });

  it("C17: wrong action/target/revision/token bindings never execute or consume; invalid issue requests mint no capability", async () => {
    const f = openFixture("cap-bind");
    const active = await createOk(f, "当前生效：先给结论。", "preference");
    const p = propose(f, "待审提案：早晨先看项目日报。", "owner");
    const p2 = propose(f, "另一条待审：晚上复盘。", "agreement");
    const { cap } = await issueOk(f, { action: "proposal.confirm", targetId: p.id, targetRevision: p.version });

    const wrongAction = await api(f, "POST", "/capabilities/act", actBody(cap, { action: "proposal.dismiss" }));
    expect(wrongAction.status).toBe(403);
    expect(wrongAction.body.error.code).toBe("CAPABILITY_ACTION_MISMATCH");
    const wrongTarget = await api(f, "POST", "/capabilities/act", actBody(cap, { targetId: p2.id }));
    expect(wrongTarget.status).toBe(403);
    expect(wrongTarget.body.error.code).toBe("CAPABILITY_TARGET_MISMATCH");
    const wrongRevision = await api(f, "POST", "/capabilities/act", actBody(cap, { targetRevision: "cm1.wrong" }));
    expect(wrongRevision.status).toBe(403);
    expect(wrongRevision.body.error.code).toBe("CAPABILITY_TARGET_MISMATCH");
    const badToken = await api(f, "POST", "/capabilities/act", actBody(cap, { capabilityToken: "cac1_tampered_token_value" }));
    expect(badToken.status).toBe(403);
    expect(badToken.body.error.code).toBe("CAPABILITY_NOT_FOUND");
    expect(badToken.text).not.toContain("cac1_tampered_token_value");
    // None of the failed consumes spent the capability or touched the proposals.
    expect(f.actionStore.get(cap.capabilityId)!.status).toBe("active");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.get(p2.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.listActive().map((e) => e.id)).toEqual([active.id]);
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(1);

    const beforeIssue = rowCount(f, "sf_companion_action_capabilities");
    const badIssues: Array<Record<string, unknown>> = [
      { action: "self_revision.activate", targetId: p.id, targetRevision: p.version },
      { action: "proposal.edit", targetId: p.id, targetRevision: p.version },
      { action: "proposal.confirm", targetId: p.id, targetRevision: 999 },
      { action: "proposal.confirm", targetId: "cm_missing", targetRevision: 1 },
      { action: "proposal.confirm", targetId: active.id, targetRevision: 1 },
      { action: "proposal.confirm", targetId: p.id, targetRevision: p.version, ownerId: OWNER },
      { action: "proposal.confirm", targetId: p.id, targetRevision: p.version, actor: { kind: "owner", ownerId: OWNER } },
      { action: "proposal.confirm", targetId: p.id, targetRevision: p.version, ttlSeconds: 0 },
      { action: "proposal.confirm", targetId: p.id, targetRevision: p.version, ttlSeconds: 301 },
      { action: "proposal.confirm", targetId: p.id, targetRevision: p.version, ttlSeconds: "60" },
      { action: "proposal.confirm", targetId: p.id, targetRevision: "1" },
      { action: "proposal.dismiss", targetId: p.id, targetRevision: p.version, supersedesId: active.id },
      { action: "proposal.dismiss", targetId: p.id, targetRevision: p.version, note: "issue 不接受 note" },
    ];
    const expected = [400, 400, 409, 404, 409, 400, 400, 400, 400, 400, 400, 400, 400];
    for (let i = 0; i < badIssues.length; i += 1) {
      const res = await api(f, "POST", "/capabilities/issue", badIssues[i]);
      expect(res.status, JSON.stringify(badIssues[i])).toBe(expected[i]);
      expect(res.text, JSON.stringify(badIssues[i])).not.toMatch(/cac1_|SQLITE/);
    }
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(beforeIssue);
    expect(f.coreStore.get(p.id)!.status).toBe("proposed");

    // The original capability still works after all the rejected attempts.
    const ok = await api(f, "POST", "/capabilities/act", actBody(cap));
    expect(ok.status).toBe(200);
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "active", version: 2, approvedBy: OWNER });
  });

  it("C18: expired and revoked capabilities are refused with 410 and zero execution; re-issued capability still works", async () => {
    const f = openFixture("cap-expiry");
    const p = propose(f, "待审提案：每周日复盘。", "agreement");
    const { cap: expired } = await issueOk(f, {
      action: "proposal.confirm", targetId: p.id, targetRevision: p.version, ttlSeconds: 30,
    });
    f.clock.advanceSeconds(30);
    const exp = await api(f, "POST", "/capabilities/act", actBody(expired));
    expect(exp.status).toBe(410);
    expect(exp.body.error.code).toBe("CAPABILITY_EXPIRED");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.get(p.id)!.approvedBy).toBeNull();
    expect(f.actionStore.get(expired.capabilityId)).toMatchObject({ status: "expired", consumedAt: null });
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(1);

    const { cap: fresh } = await issueOk(f, { action: "proposal.confirm", targetId: p.id, targetRevision: p.version });
    const revoked = f.actionStore.revoke(fresh.capabilityId, { kind: "owner", ownerId: OWNER }, "owner_cancelled");
    expect(revoked.ok).toBe(true);
    const rej = await api(f, "POST", "/capabilities/act", actBody(fresh));
    expect(rej.status).toBe(410);
    expect(rej.body.error.code).toBe("CAPABILITY_REVOKED");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1, approvedBy: null });
    expect(f.actionStore.get(fresh.capabilityId)).toMatchObject({ status: "revoked", consumedAt: null });
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(2);
  });

  it("C19: state-sensitive binding — changing the active set (or the chosen replaced row) after issue blocks apply with 409 and does not alter the proposal", async () => {
    const f = openFixture("cap-state");
    const a = await createOk(f, "生效 A：先给结论。", "preference");
    const b = await createOk(f, "生效 B：周末不催进度。", "agreement");
    const p = propose(f, "待审：回答保持简洁。", "preference");
    const { cap } = await issueOk(f, {
      action: "proposal.confirm", targetId: p.id, targetRevision: p.version, supersedesId: a.id,
    });
    // Unrelated active-set change after issue: B is retired directly.
    const retireB = f.coreStore.retireOwnerEntry(b.id, { reason: "直接改状态模拟并发" });
    expect(retireB.ok).toBe(true);
    f.clock.advanceSeconds(1);
    const stale = await api(f, "POST", "/capabilities/act", actBody(cap, { supersedesId: a.id }));
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("CORE_MEMORY_CONFLICT");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1, approvedBy: null });
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "active", version: 1 });
    expect(f.coreStore.listActive().map((e) => e.id)).toEqual([a.id]);
    // The capability was consumed by the atomic gate, so it cannot be retried.
    expect(f.actionStore.get(cap.capabilityId)!.status).toBe("consumed");
    const replay = await api(f, "POST", "/capabilities/act", actBody(cap, { supersedesId: a.id }));
    expect(replay.status).toBe(410);
    expect(replay.body.error.code).toBe("CAPABILITY_ALREADY_USED");

    // Fresh issue now binds the new state; retiring the chosen replaced row makes act stale again.
    const p2 = propose(f, "待审二：先看项目日报。", "owner");
    const { cap: cap2 } = await issueOk(f, {
      action: "proposal.confirm", targetId: p2.id, targetRevision: p2.version, supersedesId: a.id,
    });
    expect(f.coreStore.retireOwnerEntry(a.id, { reason: "并发退役" }).ok).toBe(true);
    f.clock.advanceSeconds(1);
    const stale2 = await api(f, "POST", "/capabilities/act", actBody(cap2, { supersedesId: a.id }));
    expect(stale2.status).toBe(409);
    expect(stale2.body.error.code).toBe("CORE_MEMORY_CONFLICT");
    expect(f.coreStore.get(p2.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "retired", version: 2 });
    expect(f.coreStore.listActive()).toEqual([]);
  });

  it("C20: act rejects mismatched supersedesId, notes on approve, forged fields and malformed input without executing a valid capability", async () => {
    const f = openFixture("act-shape");
    const a = await createOk(f, "生效 A。", "preference");
    const p = propose(f, "待审提案：她写下的原文。", "preference");
    const { cap } = await issueOk(f, { action: "proposal.confirm", targetId: p.id, targetRevision: p.version });
    const before = rowCount(f, "sf_companion_action_capabilities");
    const badBodies: Array<Record<string, unknown>> = [
      actBody(cap, { status: "active" }),
      actBody(cap, { approvedBy: OWNER }),
      actBody(cap, { ownerId: OWNER }),
      actBody(cap, { note: "批准时不能改写备注" }),
      actBody(cap, { capabilityToken: "" }),
      { ...actBody(cap), action: "proposal.edit" },
      { ...actBody(cap), targetId: "" },
      { ...actBody(cap), targetRevision: "" },
    ];
    const expected = [400, 400, 400, 400, 400, 400, 400, 400];
    for (let i = 0; i < badBodies.length; i += 1) {
      const res = await api(f, "POST", "/capabilities/act", badBodies[i]);
      expect(res.status, JSON.stringify(badBodies[i])).toBe(expected[i]);
      expect(res.text).not.toMatch(/cac1_|SQLITE/);
    }
    expect(f.actionStore.get(cap.capabilityId)!.status).toBe("active");
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "active", version: 1 });
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(before);
    // Still usable after the rejected shapes.
    const ok = await api(f, "POST", "/capabilities/act", actBody(cap));
    expect(ok.status).toBe(200);
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "active", version: 2 });

    // Adding a supersedesId that was not part of the issued binding is a state mismatch: the
    // proposal is not applied and the already-consumed capability cannot be retried.
    const p2 = propose(f, "第二条待审：先看项目日报。", "owner");
    const { cap: cap2 } = await issueOk(f, { action: "proposal.confirm", targetId: p2.id, targetRevision: p2.version });
    const mismatch = await api(f, "POST", "/capabilities/act", actBody(cap2, { supersedesId: a.id }));
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.error.code).toBe("CORE_MEMORY_CONFLICT");
    expect(f.coreStore.get(p2.id)).toMatchObject({ status: "proposed", version: 1, approvedBy: null });
    expect(f.coreStore.get(a.id)).toMatchObject({ status: "active", version: 1 });
    expect(f.actionStore.get(cap2.capabilityId)!.status).toBe("consumed");
    const replay = await api(f, "POST", "/capabilities/act", actBody(cap2, { supersedesId: a.id }));
    expect(replay.status).toBe(410);
    expect(replay.body.error.code).toBe("CAPABILITY_ALREADY_USED");
  });
});

// ── auth / disabled / no leak ────────────────────────────────────────────────────────────────
describe("Owner gate, disabled runtime, route fallthrough and safe errors", () => {
  it("C21: pet peer, missing peer and pairing-style bearer are denied 403 OWNER_REQUIRED before any read/write; rows stay untouched", async () => {
    const f = openFixture("auth");
    const countsBefore = {
      entries: rowCount(f, "sf_companion_core_memory"),
      caps: rowCount(f, "sf_companion_action_capabilities"),
      audit: rowCount(f, "sf_companion_action_capability_audit"),
      binding: rowCount(f, "sf_companion_core_memory_binding"),
    };
    expect(countsBefore.binding).toBe(1);
    const p = propose(f, "待审：保持原样。", "owner");
    const rowsBefore = rowCount(f, "sf_companion_core_memory");
    const tries: Array<{ peer: WebServerPeerLike | undefined; method: string; path: string; body?: unknown; hdr?: Record<string, string> }> = [
      { peer: PET_PEER, method: "GET", path: "" },
      { peer: PET_PEER, method: "POST", path: "/owner/create", body: { category: "owner", text: "宠物写入" } },
      { peer: PET_PEER, method: "POST", path: "/owner/retire", body: { id: p.id } },
      { peer: PET_PEER, method: "POST", path: "/capabilities/issue", body: { action: "proposal.confirm", targetId: p.id, targetRevision: 1 } },
      { peer: PET_PEER, method: "POST", path: "/capabilities/act", body: { capabilityToken: "cac1_x", action: "proposal.confirm", targetId: p.id, targetRevision: "x" } },
      { peer: undefined, method: "GET", path: "", hdr: { authorization: "Bearer sf_pairing_or_pet_long_lived_token" } },
      { peer: undefined, method: "POST", path: "/owner/create", body: { category: "owner", text: "无peer写入" }, hdr: { authorization: "Bearer sf_pet_token" } },
      { peer: { id: "unknown-peer" }, method: "GET", path: "" },
      { peer: { id: "unknown-peer", principal: { kind: "guest", id: "g" } }, method: "POST", path: "/owner/create", body: { category: "owner", text: "guest写入" } },
    ];
    for (const t of tries) {
      const res = await invokePanel(f.handler, t.peer, t.method, `${P}${t.path}`, t.body, t.hdr);
      expect(res.status, `${t.method} ${t.path}`).toBe(403);
      expect(res.body).toMatchObject({ ok: false, error: { code: "OWNER_REQUIRED" } });
      expect(res.headers["cache-control"]).toContain("no-store");
      expect(res.text).not.toContain("sf_pairing_or_pet");
      expect(res.text).not.toContain("宠物写入");
    }
    expect(rowCount(f, "sf_companion_core_memory")).toBe(rowsBefore);
    expect(rowCount(f, "sf_companion_action_capabilities")).toBe(countsBefore.caps);
    expect(rowCount(f, "sf_companion_action_capability_audit")).toBe(countsBefore.audit);
    expect(rowCount(f, "sf_companion_core_memory_binding")).toBe(1);
    expect(f.coreStore.get(p.id)).toMatchObject({ status: "proposed", version: 1 });
    expect(f.coreStore.listActive()).toEqual([]);
  });

  it("C22: without an enabled Companion V2 service, owner GET/POST get 404 COMPANION_CORE_MEMORY_DISABLED (no-store); unknown paths/methods fall through", async () => {
    const dir = tempDir("disabled");
    const db = openSqlite(join(dir, "control.sqlite"));
    cleanups.push(() => db.close());
    const disabledHandler = panelFor(undefined, false);
    const get = await invokePanel(disabledHandler, OWNER_PEER, "GET", P);
    expect(get.status).toBe(404);
    expect(get.body).toMatchObject({ ok: false, error: { code: "COMPANION_CORE_MEMORY_DISABLED" } });
    expect(get.headers["cache-control"]).toContain("no-store");
    for (const path of ["/owner/create", "/owner/replace", "/owner/retire", "/capabilities/issue", "/capabilities/act"]) {
      const res = await invokePanel(disabledHandler, OWNER_PEER, "POST", `${P}${path}`, { category: "owner", text: "未启用" });
      expect(res.status, path).toBe(404);
      expect(res.body.error.code).toBe("COMPANION_CORE_MEMORY_DISABLED");
    }
    // Pet is still denied by the owner gate even while disabled.
    const pet = await invokePanel(disabledHandler, PET_PEER, "GET", P);
    expect(pet.status).toBe(403);
    expect(pet.body.error.code).toBe("OWNER_REQUIRED");

    // Fake direct route context: unrelated subpaths are not claimed; disabled owner path is handled safely.
    const captured: Array<{ status: number; body: any }> = [];
    const makeCtx = (subpath: string, deps: Record<string, unknown>, isOwner = true): RouteContext => ({
      method: "GET", subpath, seg: subpath.split("/").filter(Boolean), sp: new URLSearchParams(),
      isOwner, deps, req: {}, res: { destroyed: false },
      sendJson: (status: number, _ok: boolean, data: unknown, error: unknown) => {
        captured.push({ status, body: { data, error } });
      },
      requireOwner: () => isOwner,
      denyOwnerRequired: () => { captured.push({ status: 403, body: { error: { code: "OWNER_REQUIRED" } } }); },
      readJsonBodyOrReply: async () => null,
    } as unknown as RouteContext);
    expect(await tryHandleCompanionCoreMemoryRoutes(makeCtx("/companion/self", {}))).toBe(false);
    expect(await tryHandleCompanionCoreMemoryRoutes(makeCtx("/companion/core-memory", {}))).toBe(true);
    expect(captured.pop()).toMatchObject({ status: 404, body: { error: { code: "COMPANION_CORE_MEMORY_DISABLED" } } });

    // Enabled service, fake context: unclaimed paths/methods fall through without sending a reply.
    const f = openFixture("fallthrough");
    let replies = 0;
    const enabledCtx = (method: string, subpath: string): RouteContext => ({
      method, subpath, seg: subpath.split("/").filter(Boolean), sp: new URLSearchParams(),
      isOwner: true, deps: { companionCoreMemoryService: f.service }, req: {}, res: { destroyed: false },
      sendJson: () => { replies += 1; },
      requireOwner: () => true,
      denyOwnerRequired: () => { replies += 1; },
      readJsonBodyOrReply: async () => ({ body: {}, rawText: "{}" }),
    } as unknown as RouteContext);
    expect(await tryHandleCompanionCoreMemoryRoutes(enabledCtx("GET", "/companion/core-memory/owner/create"))).toBe(false);
    expect(await tryHandleCompanionCoreMemoryRoutes(enabledCtx("POST", "/companion/core-memory/owner/nope"))).toBe(false);
    expect(await tryHandleCompanionCoreMemoryRoutes(enabledCtx("DELETE", "/companion/core-memory"))).toBe(false);
    expect(await tryHandleCompanionCoreMemoryRoutes(enabledCtx("GET", "/companion/core-memory/unknown"))).toBe(false);
    expect(replies).toBe(0);
    // Fake context without an owner: the gate replies 403 and no service read happens.
    const petCtx = enabledCtx("GET", "/companion/core-memory");
    (petCtx as { isOwner: boolean }).isOwner = false;
    (petCtx as { requireOwner: () => boolean }).requireOwner = () => {
      (petCtx as unknown as { denyOwnerRequired: () => void }).denyOwnerRequired();
      return false;
    };
    expect(await tryHandleCompanionCoreMemoryRoutes(petCtx)).toBe(true);
    expect(replies).toBe(1);
  });

  it("C23: error envelopes are fixed/content-free (no submitted text, token, hash or SQL), and successful GETs never expose tokens/hashes", async () => {
    const f = openFixture("leak");
    const forged = await api(f, "POST", "/owner/create", {
      category: "owner", text: "SECRET-BODY-TEXT-91", status: "active",
    });
    expect(forged.status).toBe(403);
    expect(forged.text).not.toContain("SECRET-BODY-TEXT-91");
    expect(forged.text).not.toMatch(/SQLITE|UNIQUE constraint|token_hash/);
    expect(Object.keys(forged.body.error).sort()).toEqual(["code", "message"]);
    expect(forged.body.error.message).toBe(companionCoreMemoryErrorMessage("CORE_MEMORY_FORBIDDEN"));

    const invalid = await api(f, "POST", "/owner/create", { category: "owner", text: "SECRET-INVALID-TEXT-92\nline" });
    expect(invalid.status).toBe(400);
    expect(invalid.text).not.toContain("SECRET-INVALID-TEXT-92");
    expect(invalid.text).not.toContain("\nline");
    expect(invalid.body.error.message).toBe(companionCoreMemoryErrorMessage("CORE_MEMORY_INVALID"));

    const p = propose(f, "待审：安全读取时不应出现确认令牌。", "owner");
    const { cap } = await issueOk(f, { action: "proposal.confirm", targetId: p.id, targetRevision: p.version });
    const hash = sha256Hex(cap.token);
    const wrong = await api(f, "POST", "/capabilities/act", actBody(cap, { targetRevision: "bad-revision-value" }));
    expect(wrong.status).toBe(403);
    expect(wrong.text).not.toContain(cap.token);
    expect(wrong.text).not.toContain(hash);
    expect(wrong.text).not.toContain("bad-revision-value");
    expect(wrong.body.error).toEqual({
      code: "CAPABILITY_TARGET_MISMATCH",
      message: companionCoreMemoryErrorMessage("CAPABILITY_TARGET_MISMATCH"),
    });
    const snap = await api(f, "GET", "");
    expect(snap.status).toBe(200);
    expect(snap.text).not.toContain(cap.token);
    expect(snap.text).not.toContain(hash);
    expect(snap.text).not.toMatch(/token_hash|tokenSalt|capabilityToken|capabilityId/);
    const listed = snap.body.data.active.concat(snap.body.data.pending, snap.body.data.history);
    for (const entry of listed) expect(Object.keys(entry)).not.toContain("ownerId");
    expect(snap.body.data.binding.ownerId).toBe(OWNER);
  });
});

// ── host wiring (default off / explicit opt-in) ──────────────────────────────────────────────
function hostContextStub() {
  return {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info(): void {}, warn(): void {}, error(): void {} },
    llm: { async *stream(): AsyncIterable<unknown> { /* never called in these tests */ } },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
}

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 8192, outputReserveTokens: 1024, safetyMarginTokens: 256,
      toolSchemaReserveTokens: 0, windowSource: "host-core-memory-owner-routes-test-window",
    },
  };
}

describe("Host wiring — core memory owner routes only exist with enabled Companion V2 runtime", () => {
  it("C24: default config wires no core service; owner GET/POST return 404 COMPANION_CORE_MEMORY_DISABLED and no core-memory rows are created", async () => {
    const dir = tempDir("host-off");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContextStub() as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCoreMemoryService).toBeUndefined();
      expect(handle.companionCoreMemory).toBeUndefined();
      const get = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", P);
      expect(get.status).toBe(404);
      expect(get.body.error.code).toBe("COMPANION_CORE_MEMORY_DISABLED");
      const post = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${P}/owner/create`, { category: "owner", text: "未启用" });
      expect(post.status).toBe(404);
      expect(post.body.error.code).toBe("COMPANION_CORE_MEMORY_DISABLED");
      const pet = await invokePanel(handle.panelHandler, PET_PEER, "GET", P);
      expect(pet.status).toBe(403);
      await handle.disposeAsync();
      handle = undefined;
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        const count = (table: string): number => Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
        expect(count("sf_companion_core_memory_binding")).toBe(0);
        expect(count("sf_companion_core_memory")).toBe(0);
        expect(count("sf_companion_action_capabilities")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("C25: explicit local V2 enable wires the service; owner routes create/replace/retire and approve drive the same store used by effectiveForContext", async () => {
    const dir = tempDir("host-on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContextStub() as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCoreMemoryService).toBeDefined();
      expect(handle.companionCoreMemory).toBeDefined();
      const panel = handle.panelHandler;
      const post = (path: string, body: unknown) => invokePanel(panel, OWNER_PEER, "POST", `${P}${path}`, body);
      const first = await post("/owner/create", { category: "preference", text: "回答先给结论。", sourceRefs: ["owner:host-test"] });
      expect(first.status).toBe(201);
      expect(first.body.data.approvedBy).toBe(OWNER);
      expect(handle.companionCoreMemory!.effectiveForContext().items.map((i) => i.text)).toEqual(["回答先给结论。"]);

      const stored = handle.companionCoreMemory!;
      const p = okData(stored.proposeFromCompanion({ text: "她提议：周末不催进度。", category: "agreement" }));
      const issued = await post("/capabilities/issue", { action: "proposal.confirm", targetId: p.id, targetRevision: p.version });
      expect(issued.status).toBe(200);
      const acted = await post("/capabilities/act", {
        capabilityToken: issued.body.data.token, action: issued.body.data.action,
        targetId: issued.body.data.target.id, targetRevision: issued.body.data.target.revision,
      });
      expect(acted.status).toBe(200);
      expect(acted.body.data.entry).toMatchObject({ id: p.id, status: "active", approvedBy: OWNER });
      expect(stored.effectiveForContext().items.map((i) => i.text)).toEqual(["她提议：周末不催进度。", "回答先给结论。"]);

      const replaced = await post("/owner/replace", {
        supersedesId: first.body.data.id, category: "preference", text: "回答先给结论，再补一条依据。",
      });
      expect(replaced.status).toBe(201);
      expect(stored.effectiveForContext().items.map((i) => i.text)).toEqual(["她提议：周末不催进度。", "回答先给结论，再补一条依据。"]);
      const get = await invokePanel(panel, OWNER_PEER, "GET", `${P}?limit=10`);
      expect(get.status).toBe(200);
      expect(get.body.data.history).toHaveLength(1);
      expect(get.body.data.history[0].id).toBe(first.body.data.id);
      expect(get.body.data.limits.used).toMatchObject({ activeEntries: 2, pendingProposals: 0 });
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
