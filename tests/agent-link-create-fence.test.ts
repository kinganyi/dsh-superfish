/**
 * Task fix-create-fence@v1 delivery record (offline synthetic DB/drivers only, as-of 2026-12-29).
 * Coverage here:
 *  - confirmed deletion + new input: source close, create revocation, pending-notes removal/edit/
 *    reorder/addition, abort, explicit revoke/clear/unbind during the final `creating` identity
 *    wait -> rejected/REVOKED (or the existing terminal receipt) with driver.create/send zero
 *    after the prior turn, no body/note leakage; control still creates once and G1→G2.
 *  - driver-side async wait refuses through the local callback -> rejected REVOKED, no
 *    CREATE_UNKNOWN; non-sync create authorization refuses before driver.create; a healthy
 *    binding is preserved for an unsent pre-submit refusal; sent=true-shaped refusal and
 *    generic failures stay CREATE_UNKNOWN and are never retried.
 *  - remote DSH tunnel driver: false/invalid guards reject locally before callRpc; true/omitted
 *    creates once; callback/marker never enters the RPC payload; RPC failures stay submitted.
 *  - follow-up tightening: async authorize + async-only identity refuses before driver.create
 *    (sync authorize control still creates); ACP setModel / newSession forged-code failures
 *    stay submitted; remote DSH RPC errors carrying refusal-like fields are downgraded.
 *  - driver-specific fences live in tests/agent-link-{dsh,codex,other,remote-ssh}.test.ts.
 * Evidence (offline): initial counterexamples against baseline 71504e9 source -> EXIT 1,
 * 18 failed / 251 passed (269 tests, 6 failed files); the five boundary cases added for the
 * tightening review against the pre-tightening source -> 4 failed / 62 passed in the two
 * affected files; final tightened source -> full frozen 9 files EXIT 0, 274 passed / 0 failed.
 * Not verified here: real accounts, real network, desktop, production databases, or whether a
 * real external target actually created a session; only synthetic in-process/in-memory DB proof.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureMigrations } from "../src/storage/migrator";
import {
  AgentLinkService,
  type AgentLinkBindExistingInput,
  type AgentLinkBindPendingInput,
  type AgentLinkServiceOptions,
} from "../src/app/orchestration/agent-link-service";
import { createRemoteTunnelDshDriver } from "../src/host/adapters/agent-link-remote-dsh-driver.ts";
import type {
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link";

const root = new URL("../", import.meta.url);
const control = join(fileURLToPath(root), "src/storage/migrations/control");
const SCOPE: LinkScope = { app: "dsh", deviceId: "dev-A", profileId: "acct-1", workspace: "/ws/a" };
const FP = "fp-create-fence";
const SECRET = "  机密正文\n`x` 🙂  ";
const NOTE_A = "备注甲机密原文";
const NOTE_B = "备注乙机密原文";

function caps(overrides: Partial<LinkCapabilities> = {}): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
    create: true,
    resume: true,
    context: true,
    observe: true,
    ...overrides,
  };
}

function target(nativeId = "nat-1", scope: LinkScope = SCOPE, title = "原会话"): LinkTarget {
  return { ...scope, nativeId, title };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean, limit = 1000): Promise<void> {
  for (let index = 0; index < limit; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition not reached");
}

function createRefusal(patch: Record<string, unknown> = {}): Error {
  return Object.assign(new Error("AUTHORIZATION_UNVERIFIED"), {
    name: "LinkCreateRefused",
    code: "AUTHORIZATION_UNVERIFIED",
    preSubmit: true,
    sent: false,
    ...patch,
  });
}

class FenceDriver implements LinkDriver {
  scope: LinkScope;
  capabilities: LinkCapabilities;
  targets = new Map<string, LinkTarget>();
  calls: Array<{ method: string; input: unknown; authorizeCreate?: unknown }> = [];
  inspectFn?: (nativeId: string) => LinkCheck | Promise<LinkCheck>;
  createBehavior: "submit" | "invoke-callback" | "refuse" | "throw-generic" | "throw-refusal-sent" = "submit";
  createGate: (() => Promise<void>) | null = null;
  submissions = 0;
  sendFn?: (input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }) => LinkResult | Promise<LinkResult>;
  counter = 0;

  constructor(scope: LinkScope, capabilities: LinkCapabilities) {
    this.scope = scope;
    this.capabilities = capabilities;
  }

  async list() {
    this.calls.push({ method: "list", input: "" });
    return { targets: [...this.targets.values()], complete: true };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    this.calls.push({ method: "inspect", input: nativeId });
    if (this.inspectFn) return this.inspectFn(nativeId);
    const found = this.targets.get(nativeId);
    return found ? { status: "ready", target: found } : { status: "deleted" };
  }

  async create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    this.calls.push({ method: "create", input, authorizeCreate });
    if (this.createGate) await this.createGate();
    if (this.createBehavior === "invoke-callback") {
      const allowed = authorizeCreate === undefined
        ? true
        : (() => { try { return authorizeCreate() === true; } catch { return false; } })();
      if (!allowed) throw createRefusal();
    } else if (this.createBehavior === "refuse") {
      throw createRefusal();
    } else if (this.createBehavior === "throw-generic") {
      throw new Error("create timeout after submit");
    } else if (this.createBehavior === "throw-refusal-sent") {
      throw createRefusal({ sent: true });
    }
    this.submissions += 1;
    this.counter += 1;
    const created: LinkTarget = { ...this.scope, nativeId: `nat-new-${this.counter}`, title: input.title };
    this.targets.set(created.nativeId, created);
    return created;
  }

  async send(input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }): Promise<LinkResult> {
    this.calls.push({ method: "send", input });
    if (this.sendFn) return this.sendFn(input);
    return { status: "completed", reply: `reply:${input.text}`, eventId: `evt-${this.counter}` };
  }

  async observe(): Promise<LinkTurn[]> {
    this.calls.push({ method: "observe", input: null });
    return [];
  }

  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  callsOf<T = any>(method: string): T[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.input as T);
  }
}

let dir: string;
let seedPath: string;
let serial = 0;
let clock = 0;
const openDbs: SqlDatabase[] = [];

function tickNow(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 29, 1, 0, 0) + clock * 1000).toISOString();
}

function openCopiedDb(): SqlDatabase {
  const path = join(dir, `db-${++serial}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

interface Env {
  db: SqlDatabase;
  driver: FenceDriver;
  service: AgentLinkService;
}

function createEnv(options: Partial<AgentLinkServiceOptions> = {}, driverCaps: LinkCapabilities = caps()): Env {
  const db = openCopiedDb();
  const driver = new FenceDriver(SCOPE, driverCaps);
  const service = new AgentLinkService(db, { now: tickNow, ...options });
  service.registerDriver(driver);
  return { db, driver, service };
}

function bindInput(patch: Partial<AgentLinkBindExistingInput> = {}): AgentLinkBindExistingInput {
  return { sessionUid: "sess-1", ...SCOPE, tier: "sidebar", mode: "self", nativeId: "nat-1", ...patch };
}

function pendingInput(patch: Partial<AgentLinkBindPendingInput> = {}): AgentLinkBindPendingInput {
  return { sessionUid: "sess-1", ...SCOPE, tier: "sidebar", mode: "self", title: "新会话", ...patch };
}

function seedTarget(driver: FenceDriver, nativeId = "nat-1", title = "原会话"): LinkTarget {
  const created = target(nativeId, SCOPE, title);
  driver.targets.set(nativeId, created);
  return created;
}

function rawText(db: SqlDatabase, table: "sf_agent_link_turns" | "sf_agent_link_requests" | "sf_agent_link_bindings", column: string): string {
  return db.prepare(`SELECT ${column} AS v FROM ${table}`).all().map((row) => String(row.v ?? "")).join("\n");
}

async function prepareDeletedTurn(env: Env, options: {
  keepContext?: boolean;
} = {}): Promise<void> {
  seedTarget(env.driver, "nat-1", "旧会话");
  await env.service.bindExisting(bindInput({ keepContext: options.keepContext ?? true, identityFingerprint: FP }));
  const first = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "prior user" });
  expect(first).toMatchObject({ status: "completed", reply: "reply:prior user" });
  env.driver.targets.delete("nat-1");
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-agent-link-create-fence-"));
  seedPath = join(dir, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch { /* ignore */ }
  }
});

afterAll(() => {
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-agent-link-create-fence-")) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

describe("create fence: final synchronous authorization after the last identity wait", () => {
  it("confirmed deletion: source close, create revoke, notes revoke/edit/reorder/add, abort, revoke, clear and unbind during the creating identity wait all stop before driver.create", async () => {
    type Scenario = {
      name: string;
      notes?: string[];
      mutation: "closed" | "create-revoked" | "notes-removed" | "notes-edited" | "notes-reordered" | "notes-added" | "abort" | "revoke" | "unbind" | "clear";
      expectStatus: "rejected" | "uncertain";
      expectReason: string;
      expectBinding: string;
    };
    const scenarios: Scenario[] = [
      { name: "source-closed", mutation: "closed", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "create-auth-revoked", mutation: "create-revoked", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "notes-removed", notes: [NOTE_A, NOTE_B], mutation: "notes-removed", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "notes-edited", notes: [NOTE_A, NOTE_B], mutation: "notes-edited", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "notes-reordered", notes: [NOTE_A, NOTE_B], mutation: "notes-reordered", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "notes-added", notes: [NOTE_A, NOTE_B], mutation: "notes-added", expectStatus: "rejected", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "aborted", mutation: "abort", expectStatus: "rejected", expectReason: "ABORTED", expectBinding: "deleted" },
      { name: "revoked", mutation: "revoke", expectStatus: "uncertain", expectReason: "REVOKED", expectBinding: "revoked" },
      { name: "unbound", mutation: "unbind", expectStatus: "uncertain", expectReason: "UNBOUND", expectBinding: "unbound" },
      { name: "cleared", mutation: "clear", expectStatus: "uncertain", expectReason: "CLEARED", expectBinding: "unknown" },
    ];
    for (const scenario of scenarios) {
      let active = true;
      let allowCreate = true;
      let currentNotes = scenario.notes === undefined ? [] : [...scenario.notes];
      let intervened = false;
      let notesChecks = 0;
      const entered = deferred<void>();
      const gate = deferred<string>();
      const abort = new AbortController();
      const env = createEnv({
        authorize: (ctx) => {
          if (ctx.action === "create" && !allowCreate) return false;
          return active;
        },
        authorizeNotes: (_ctx, notes) => {
          if (scenario.notes === undefined) return false;
          notesChecks += 1;
          const pending = [...(notes ?? [])];
          expect(pending, scenario.name).toEqual(scenario.notes);
          return pending.length === currentNotes.length
            && pending.every((item, index) => item === currentNotes[index]);
        },
      });
      env.service.setIdentityReader(async () => {
        if (!intervened) {
          const row = env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_requests WHERE status='creating'").get() as { n?: number } | undefined;
          if (row?.n === 1) {
            intervened = true;
            entered.resolve();
            return await gate.promise;
          }
        }
        return FP;
      });
      await prepareDeletedTurn(env);
      expect(await env.service.verifyBinding("sess-1"), scenario.name).toEqual({ status: "deleted" });
      const pending = env.service.sendTurn({
        sessionUid: "sess-1",
        requestId: `create-fence-${scenario.name}`,
        expectedGeneration: 1,
        text: SECRET,
        ...(scenario.notes !== undefined ? { notes: scenario.notes } : {}),
        signal: abort.signal,
      });
      await entered.promise;
      expect(intervened, scenario.name).toBe(true);
      expect(env.driver.count("create"), scenario.name).toBe(0);
      if (scenario.mutation === "closed") active = false;
      if (scenario.mutation === "create-revoked") allowCreate = false;
      if (scenario.mutation === "notes-removed") currentNotes = [NOTE_B];
      if (scenario.mutation === "notes-edited") currentNotes = ["备注甲被改正文", NOTE_B];
      if (scenario.mutation === "notes-reordered") currentNotes = [NOTE_B, NOTE_A];
      if (scenario.mutation === "notes-added") currentNotes = [NOTE_A, NOTE_B, "备注丙新增"];
      if (scenario.mutation === "abort") abort.abort();
      if (scenario.mutation === "revoke") expect(env.service.revoke("sess-1", 1)).toBe(true);
      if (scenario.mutation === "unbind") expect(env.service.unbind("sess-1", 1)).toBe(true);
      if (scenario.mutation === "clear") expect(env.service.clear("sess-1", 1)).toBe(true);
      gate.resolve(FP);
      const result = await pending;
      expect(result.status, scenario.name).toBe(scenario.expectStatus);
      expect(result.reason, scenario.name).toBe(scenario.expectReason);
      expect(result.reply, scenario.name).toBeUndefined();
      // The actual driver create/send were never entered after the revoke arrived.
      expect(env.driver.count("create"), scenario.name).toBe(0);
      expect(env.driver.count("send"), scenario.name).toBe(1);
      expect(env.driver.submissions, scenario.name).toBe(0);
      const binding = env.service.getBinding("sess-1");
      expect(binding?.status, scenario.name).toBe(scenario.expectBinding);
      if (scenario.mutation !== "clear") expect(binding?.createUnknown, scenario.name).toBe(false);
      if (scenario.notes !== undefined) expect(notesChecks, scenario.name).toBeGreaterThanOrEqual(2);
      for (const marker of [SECRET, SECRET.trim(), ...(scenario.notes ?? []), ...currentNotes]) {
        expect(rawText(env.db, "sf_agent_link_requests", "result_json"), scenario.name).not.toContain(marker);
        expect(rawText(env.db, "sf_agent_link_turns", "text"), scenario.name).not.toContain(marker);
      }
    }
  });

  it("control: confirmed deletion still creates once, advances G1→G2, carries only prior history and keeps input verbatim", async () => {
    const env = createEnv({ authorize: () => true, authorizeNotes: () => true });
    env.service.setIdentityReader(async () => FP);
    await prepareDeletedTurn(env);
    env.driver.counter = 1; // next created target is nat-new-2
    const result = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r2", expectedGeneration: 1, text: SECRET, notes: [NOTE_A],
    });
    expect(result).toMatchObject({ status: "completed", reply: `reply:${SECRET}`, generation: 2, target: { nativeId: "nat-new-2" } });
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.submissions).toBe(1);
    expect(env.driver.count("send")).toBe(2);
    const createCall = env.driver.calls.find((call) => call.method === "create")!;
    expect(createCall.input).toEqual({ title: "旧会话", requestId: "agent-link-create:sess-1:1:2" });
    expect(typeof createCall.authorizeCreate).toBe("function");
    expect(Object.keys(createCall.input as object).sort()).toEqual(["requestId", "title"]);
    expect(JSON.stringify(createCall.input)).not.toContain("authorizeCreate");
    const sendCall = env.driver.callsOf<{ target: LinkTarget; text: string; history: LinkTurn[]; notes: string[] }>("send")[1]!;
    expect(sendCall.target.nativeId).toBe("nat-new-2");
    expect(sendCall.text).toBe(SECRET);
    expect(sendCall.notes).toEqual([NOTE_A]);
    expect(sendCall.history).toEqual([
      { role: "user", text: "prior user", eventId: "r1#user" },
      { role: "assistant", text: "reply:prior user", eventId: "evt-0" },
    ]);
    expect(sendCall.history.some((turn) => turn.text === SECRET)).toBe(false);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      nativeId: "nat-new-2", generation: 2, status: "ready", createUnknown: false,
    });
    // Replay, verify and the next turn never rebuild.
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r2", expectedGeneration: 1, text: SECRET, notes: [NOTE_A],
    });
    expect(replay).toMatchObject({ status: "completed", reply: `reply:${SECRET}` });
    expect(await env.service.verifyBinding("sess-1")).toMatchObject({ status: "ready", target: { nativeId: "nat-new-2" } });
    const next = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "下一轮" });
    expect(next).toMatchObject({ status: "completed", generation: 2 });
    const lastSend = env.driver.callsOf<{ target: LinkTarget; history: LinkTurn[]; notes: string[] }>("send").at(-1)!;
    expect(lastSend.target.nativeId).toBe("nat-new-2");
    expect(lastSend.history).toEqual([]);
    expect(lastSend.notes).toEqual([]);
    expect(env.driver.count("create")).toBe(1);
  });
});

describe("create fence: driver callback and pre-submit refusal semantics", () => {
  it("driver's own async wait: authorization revokes before its local callback; the refusal is settled as rejected REVOKED without CREATE_UNKNOWN and no body leaks", async () => {
    let active = true;
    const env = createEnv({ authorize: () => active });
    const gate = deferred<void>();
    env.driver.createGate = () => gate.promise;
    env.driver.createBehavior = "invoke-callback";
    env.service.bindForNextTurn(pendingInput({ title: "门禁" }));
    const pending = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-driver-wait", text: SECRET });
    await until(() => env.driver.count("create") === 1);
    expect(env.driver.count("send")).toBe(0);
    active = false;
    gate.resolve();
    const result = await pending;
    expect(result).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(result.reply).toBeUndefined();
    expect(env.driver.submissions).toBe(0);
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.count("send")).toBe(0);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "revoked", nativeId: null, generation: 2, createUnknown: false,
    });
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain(SECRET);
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain(SECRET);
  });

  it("a non-synchronous authorization at the service create fence refuses before driver.create, keeps the healthy pending binding and creates once after a fresh synchronous approval", async () => {
    let createCalls = 0;
    let asyncMode = true;
    const env = createEnv({
      authorize: (ctx) => {
        if (ctx.action !== "create") return true;
        createCalls += 1;
        // The initial pre-dispatch check answers synchronously; the final fence probe turns
        // asynchronous and therefore cannot confirm a synchronous commit.
        return asyncMode && createCalls >= 2 ? Promise.resolve(true) : true;
      },
    });
    env.driver.createBehavior = "invoke-callback";
    env.service.bindForNextTurn(pendingInput({ title: "健康绑定" }));
    const denied = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-async-create", text: SECRET });
    expect(denied).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(denied.reply).toBeUndefined();
    expect(env.driver.count("create")).toBe(0);
    expect(env.driver.submissions).toBe(0);
    expect(env.driver.count("send")).toBe(0);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "pending", nativeId: null, generation: 1, createUnknown: false,
    });
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain(SECRET);
    asyncMode = false;
    const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-sync-create", text: SECRET });
    expect(ok).toMatchObject({ status: "completed", reply: `reply:${SECRET}`, generation: 2 });
    expect(env.driver.submissions).toBe(1);
    expect(env.driver.count("send")).toBe(1);
    expect(createCalls).toBeGreaterThanOrEqual(2);
  });

  it("after awaiting an async create authorization answer, an async-only identity reader cannot be skipped: refuse before driver.create", async () => {
    const env = createEnv({
      authorize: (ctx) => (ctx.action === "create" ? Promise.resolve(true) : true),
    });
    env.service.setIdentityReader(async () => "fp-async-create");
    env.service.bindForNextTurn(pendingInput({ title: "异步身份", identityFingerprint: "fp-async-create" }));
    const denied = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-async-auth-async-id", text: SECRET,
    });
    expect(denied).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(denied.reply).toBeUndefined();
    expect(env.driver.count("create")).toBe(0);
    expect(env.driver.submissions).toBe(0);
    expect(env.driver.count("send")).toBe(0);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "pending", nativeId: null, generation: 1, createUnknown: false,
    });
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain(SECRET);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("CREATE_UNKNOWN");
  });

  it("sync authorize with the same async-only identity reader still creates once after the awaited identity gate", async () => {
    const env = createEnv({ authorize: () => true });
    env.service.setIdentityReader(async () => "fp-async-create");
    env.service.bindForNextTurn(pendingInput({ title: "同步授权异步身份", identityFingerprint: "fp-async-create" }));
    const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-sync-auth-async-id", text: SECRET });
    expect(ok).toMatchObject({ status: "completed", reply: `reply:${SECRET}`, generation: 2 });
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.submissions).toBe(1);
    expect(env.driver.count("send")).toBe(1);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "ready", nativeId: "nat-new-1", generation: 2, createUnknown: false,
    });
  });

  it("a driver pre-submit refusal is rejected without CREATE_UNKNOWN or revoking a healthy binding; a contradictory sent=true refusal stays CREATE_UNKNOWN and blocks retries", async () => {
    {
      const env = createEnv({ authorize: () => true });
      env.driver.createBehavior = "refuse";
      env.service.bindForNextTurn(pendingInput({ title: "未提交拒绝" }));
      const refused = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-refused", text: SECRET });
      expect(refused).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      expect(refused.reply).toBeUndefined();
      expect(env.driver.count("create")).toBe(1);
      expect(env.driver.submissions).toBe(0);
      expect(env.driver.count("send")).toBe(0);
      expect(env.service.getBinding("sess-1")).toMatchObject({
        status: "pending", nativeId: null, generation: 1, createUnknown: false,
      });
      const row = env.db.prepare("SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id='r-refused'").get() as { status?: string; resultJson?: string } | undefined;
      expect(row?.status).toBe("rejected");
      expect(String(row?.resultJson)).not.toContain("CREATE_UNKNOWN");
      expect(String(row?.resultJson)).not.toContain(SECRET);
      // A healthy binding remains usable: a fresh request with a normal driver creates/sends once.
      env.driver.createBehavior = "submit";
      const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-refused-next", text: SECRET });
      expect(ok).toMatchObject({ status: "completed", reply: `reply:${SECRET}`, generation: 2 });
      expect(env.driver.submissions).toBe(1);
      expect(env.driver.count("send")).toBe(1);
    }
    {
      const env = createEnv({ authorize: () => true });
      env.driver.createBehavior = "throw-refusal-sent";
      env.service.bindForNextTurn(pendingInput({ title: "已提交的拒绝形状" }));
      const unknown = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-sent", text: SECRET });
      expect(unknown).toMatchObject({ status: "uncertain", reason: "CREATE_UNKNOWN" });
      expect(env.driver.count("create")).toBe(1);
      expect(env.driver.count("send")).toBe(0);
      expect(env.service.getBinding("sess-1")).toMatchObject({
        status: "unknown", nativeId: null, createUnknown: true,
      });
      const replay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-sent", text: SECRET });
      expect(replay).toMatchObject({ status: "uncertain", reason: "CREATE_UNKNOWN" });
      const other = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-sent-other", text: "换ID" });
      expect(other).toMatchObject({ status: "rejected", reason: "CREATE_UNKNOWN_PENDING" });
      expect(env.driver.count("create")).toBe(1);
      expect(env.driver.count("send")).toBe(0);
    }
  });

  it("a generic post-submit create failure remains CREATE_UNKNOWN and is never retried by a new request ID", async () => {
    const env = createEnv({ authorize: () => true });
    env.driver.createBehavior = "throw-generic";
    env.service.bindForNextTurn(pendingInput({ title: "未知结果" }));
    const failed = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-generic", text: SECRET });
    expect(failed).toMatchObject({ status: "uncertain", reason: "CREATE_UNKNOWN" });
    expect(failed.reply).toBeUndefined();
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.count("send")).toBe(0);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "unknown", createUnknown: true });
    const other = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-generic-other", text: "换ID也不重试" });
    expect(other).toMatchObject({ status: "rejected", reason: "CREATE_UNKNOWN_PENDING" });
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.count("send")).toBe(0);
  });
});

describe("remote DSH tunnel driver create fence", () => {
  const remoteScope: LinkScope = { app: "dsh", deviceId: "dev-remote-1", profileId: "prof-remote", workspace: "/remote/ws" };

  function makeRemoteDriver(callRpc: (op: string, payload: Record<string, unknown>) => Promise<unknown>): LinkDriver {
    return createRemoteTunnelDshDriver({
      scope: remoteScope,
      capabilities: caps(),
      fingerprint: "fp-remote",
      callRpc,
    });
  }

  it("guard false/invalid rejects locally before the RPC; true or omitted sends one create RPC without the local callback or marker", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
      const rpc = async (op: string, payload: Record<string, unknown>) => {
        calls.push({ op, payload });
        return {
          app: "dsh", deviceId: "local", profileId: remoteScope.profileId, workspace: remoteScope.workspace,
          nativeId: `nat-remote-${calls.length}`, title: "远端新会话",
        };
      };
      const driver = makeRemoteDriver(rpc);
      const guardedCreate = driver.create.bind(driver) as unknown as (
        input: { title: string; requestId: string }, guard?: unknown,
      ) => Promise<LinkTarget>;
      const invalidGuards: Array<[string, unknown]> = [
        ["false", () => false],
        ["throw", () => { throw new Error("synthetic-revoked"); }],
        ["truthy-number", () => 1],
        ["truthy-string", () => "true"],
        ["object", () => ({})],
        ["null-return", () => null],
        ["async-true", async () => true],
        ["async-reject", () => Promise.reject(new Error("synthetic-revoked-later"))],
        ["thenable-reject", () => ({
          then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error("synthetic-thenable")); },
        })],
        ["null-guard", null],
        ["boolean-guard", false],
      ];
      for (const [label, guard] of invalidGuards) {
        let caught: unknown;
        try {
          await guardedCreate({ title: "拒绝", requestId: `req-create-bad-${label}` }, guard);
        } catch (error) {
          caught = error;
        }
        expect(caught, label).toMatchObject({
          code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
        });
      }
      expect(calls).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);

      const guard = Object.assign(() => true, { marker: "LOCAL-REMOTE-DSH-CREATE-GUARD" });
      const created = await guardedCreate({ title: "远端新会话", requestId: "req-create-ok" }, guard);
      expect(created).toEqual({
        app: "dsh", deviceId: "dev-remote-1", profileId: "prof-remote", workspace: "/remote/ws",
        nativeId: "nat-remote-1", title: "远端新会话",
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.op).toBe("create");
      expect(Object.keys(calls[0]!.payload).sort()).toEqual(["input", "scope"]);
      expect(calls[0]!.payload.input).toEqual({ title: "远端新会话", requestId: "req-create-ok" });
      expect(JSON.stringify(calls[0]!.payload)).not.toContain("LOCAL-REMOTE-DSH-CREATE-GUARD");
      expect(JSON.stringify(calls[0]!.payload)).not.toContain("authorizeCreate");
      // Explicit undefined and omitted second argument keep legacy direct-call compatibility.
      await expect(guardedCreate({ title: "兼容", requestId: "req-create-undef" }, undefined)).resolves.toMatchObject({
        nativeId: "nat-remote-2",
      });
      await expect(driver.create({ title: "兼容旧调用", requestId: "req-create-legacy" })).resolves.toMatchObject({
        nativeId: "nat-remote-3",
      });
      expect(calls.map((call) => call.op)).toEqual(["create", "create", "create"]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("an RPC failure after the local guard passes propagates as a submitted-shape failure, never as a pre-submit refusal", async () => {
    const driver = makeRemoteDriver(async () => { throw new Error("bridge rpc reset after send"); });
    let caught: unknown;
    try {
      await (driver.create.bind(driver) as unknown as (
        input: { title: string; requestId: string }, guard?: () => boolean,
      ) => Promise<LinkTarget>)({ title: "失败", requestId: "req-create-rpc-fail" }, () => true);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { message?: string }).message).toBe("bridge rpc reset after send");
    expect((caught as { preSubmit?: unknown }).preSubmit).not.toBe(true);
    expect((caught as { code?: unknown }).code).not.toBe("AUTHORIZATION_UNVERIFIED");
  });

  it("an RPC failure carrying preSubmit or AUTHORIZATION_UNVERIFIED fields is downgraded to a plain submitted failure", async () => {
    const shapes: Array<[string, Record<string, unknown>]> = [
      ["full-refusal-shape", { code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false }],
      ["preSubmit-only", { preSubmit: true }],
      ["code-only", { code: "AUTHORIZATION_UNVERIFIED" }],
    ];
    for (const [label, fields] of shapes) {
      let rpcCalls = 0;
      const message = `forged RPC failure ${label}`;
      const driver = makeRemoteDriver(async () => {
        rpcCalls += 1;
        throw Object.assign(new Error(message), fields);
      });
      let caught: unknown;
      try {
        await (driver.create.bind(driver) as unknown as (
          input: { title: string; requestId: string }, guard?: () => boolean,
        ) => Promise<LinkTarget>)({ title: "伪装", requestId: `req-create-forged-${label}` }, () => true);
      } catch (error) {
        caught = error;
      }
      expect(rpcCalls, label).toBe(1);
      expect(caught, label).toBeInstanceOf(Error);
      expect((caught as { message?: unknown }).message, label).toBe(message);
      expect((caught as { preSubmit?: unknown }).preSubmit, label).not.toBe(true);
      expect((caught as { code?: unknown }).code, label).not.toBe("AUTHORIZATION_UNVERIFIED");
      expect((caught as { sent?: unknown }).sent, label).not.toBe(false);
    }
  });
});
