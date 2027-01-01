import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureMigrations } from "../src/storage/migrator";
import {
  AgentLinkError,
  AgentLinkService,
  CONTEXT_TRUNCATED_NOTICE,
  recommendLinkTier,
  type AgentLinkBindExistingInput,
  type AgentLinkBindPendingInput,
  type AgentLinkServiceOptions,
} from "../src/app/orchestration/agent-link-service";
import type {
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkEvidence,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../src/shared/agent-link";

const root = new URL("../", import.meta.url);
const control = join(fileURLToPath(root), "src/storage/migrations/control");
const SCOPE: LinkScope = { app: "dsh", deviceId: "dev-A", profileId: "acct-1", workspace: "/ws/a" };

interface CapsOverrides {
  tiers?: Partial<Record<LinkTier, LinkEvidence>>;
  create?: boolean;
  resume?: boolean;
  context?: boolean;
  observe?: boolean;
  models?: string[];
}

function caps(overrides: CapsOverrides = {}): LinkCapabilities {
  const out: LinkCapabilities = {
    tiers: {
      sidebar: overrides.tiers?.sidebar ?? "available",
      background: overrides.tiers?.background ?? "unsupported",
      task: overrides.tiers?.task ?? "unsupported",
      connector: overrides.tiers?.connector ?? "unsupported",
    },
    create: overrides.create ?? true,
    resume: overrides.resume ?? true,
    context: overrides.context ?? true,
    observe: overrides.observe ?? true,
  };
  if (overrides.models !== undefined) out.models = [...overrides.models];
  return out;
}

function target(nativeId = "nat-1", scope: LinkScope = SCOPE, title = "原会话"): LinkTarget {
  return { ...scope, nativeId, title };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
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

class FakeDriver implements LinkDriver {
  scope: LinkScope;
  capabilities: LinkCapabilities;
  targets = new Map<string, LinkTarget>();
  calls: Array<{ method: string; input: unknown }> = [];
  inspectFn?: (nativeId: string) => LinkCheck | Promise<LinkCheck>;
  createFn?: (input: { title: string; requestId: string; model?: string }) => LinkTarget | Promise<LinkTarget>;
  sendFn?: (input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }) => LinkResult | Promise<LinkResult>;
  observeFn?: (nativeId: string) => LinkTurn[] | Promise<LinkTurn[]>;
  listFn?: (query: string) => { targets: LinkTarget[]; complete: boolean } | Promise<{ targets: LinkTarget[]; complete: boolean }>;
  counter = 0;

  constructor(scope: LinkScope, capabilities: LinkCapabilities) {
    this.scope = scope;
    this.capabilities = capabilities;
  }

  async list(query: string) {
    this.calls.push({ method: "list", input: query });
    if (this.listFn) return this.listFn(query);
    return { targets: [...this.targets.values()].filter((item) => item.title.includes(query) || query === ""), complete: true };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    this.calls.push({ method: "inspect", input: nativeId });
    if (this.inspectFn) return this.inspectFn(nativeId);
    const found = this.targets.get(nativeId);
    return found ? { status: "ready", target: found } : { status: "deleted" };
  }

  async create(input: { title: string; requestId: string; model?: string }): Promise<LinkTarget> {
    this.calls.push({ method: "create", input });
    if (this.createFn) return this.createFn(input);
    this.counter += 1;
    const created: LinkTarget = { ...this.scope, nativeId: `nat-${this.counter}`, title: input.title };
    this.targets.set(created.nativeId, created);
    return created;
  }

  async send(input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }): Promise<LinkResult> {
    this.calls.push({ method: "send", input });
    if (this.sendFn) return this.sendFn(input);
    return { status: "completed", reply: `reply:${input.text}`, eventId: `evt-${++this.counter}` };
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    this.calls.push({ method: "observe", input: nativeId });
    if (this.observeFn) return this.observeFn(nativeId);
    return [];
  }

  async close(): Promise<void> {
    this.calls.push({ method: "close", input: null });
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
  return new Date(Date.UTC(2026, 11, 28, 12, 0, 0) + clock * 1000).toISOString();
}

function makeService(db: SqlDatabase, options: Partial<AgentLinkServiceOptions> = {}): AgentLinkService {
  return new AgentLinkService(db, { now: tickNow, ...options });
}

function openCopiedDb(): { db: SqlDatabase; path: string } {
  const path = join(dir, `db-${++serial}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return { db, path };
}

interface Env {
  db: SqlDatabase;
  path: string;
  driver: FakeDriver;
  service: AgentLinkService;
}

function createEnv(
  options: Partial<AgentLinkServiceOptions> = {},
  driverCaps: LinkCapabilities = caps(),
  scope: LinkScope = SCOPE,
): Env {
  const { db, path } = openCopiedDb();
  const driver = new FakeDriver(scope, driverCaps);
  const service = makeService(db, options);
  service.registerDriver(driver);
  return { db, path, driver, service };
}

function bindInput(patch: Partial<AgentLinkBindExistingInput> = {}): AgentLinkBindExistingInput {
  return { sessionUid: "sess-1", ...SCOPE, tier: "sidebar", mode: "self", nativeId: "nat-1", ...patch };
}

function pendingInput(patch: Partial<AgentLinkBindPendingInput> = {}): AgentLinkBindPendingInput {
  return { sessionUid: "sess-1", ...SCOPE, tier: "sidebar", mode: "self", title: "新会话", ...patch };
}

function seedTarget(driver: FakeDriver, nativeId = "nat-1", title = "原会话", scope: LinkScope = driver.scope): LinkTarget {
  const created = target(nativeId, scope, title);
  driver.targets.set(nativeId, created);
  return created;
}

function rawText(db: SqlDatabase, table: "sf_agent_link_turns" | "sf_agent_link_requests" | "sf_agent_link_bindings", column: string): string {
  return db.prepare(`SELECT ${column} AS v FROM ${table}`).all().map((row) => String(row.v ?? "")).join("\n");
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-agent-link-core-"));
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
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-agent-link-core-")) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

describe("0083 migration", () => {
  it("applies on a fresh temporary control database, is idempotent, and keeps integrity", () => {
    const path = join(dir, "migration.sqlite");
    const db = openSqlite(path);
    openDbs.push(db);
    const first = ensureMigrations(db, "control");
    expect(first).toEqual({ applied: 83, version: 83 });
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(83);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 83").get()?.name).toBe("0083_v98_agent_links.sql");
    const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'sf_agent_link_%' ORDER BY name`)
      .all().map((row) => String(row.name));
    expect(tables).toEqual([
      "sf_agent_link_bindings", "sf_agent_link_requests", "sf_agent_link_targets", "sf_agent_link_turns",
    ]);
    const indexes = db.prepare(`SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'idx_sf_agent_link_%' ORDER BY name`)
      .all().map((row) => String(row.name));
    expect(indexes).toContain("idx_sf_agent_link_targets_one_active");
    expect(indexes).toContain("idx_sf_agent_link_turns_once");
    const bindingPk = db.prepare("PRAGMA table_info(sf_agent_link_bindings)").all()
      .filter((row) => Number(row.pk) === 1).map((row) => String(row.name));
    expect(bindingPk).toEqual(["session_uid"]);
    expect(db.prepare("PRAGMA table_info(sf_agent_link_bindings)").all().map((row) => String(row.name)))
      .toContain("create_unknown");
    const targetPk = db.prepare("PRAGMA table_info(sf_agent_link_targets)").all()
      .filter((row) => Number(row.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((row) => String(row.name));
    expect(targetPk).toEqual(["session_uid", "generation"]);
    expect(() => db.prepare(`INSERT INTO sf_agent_link_bindings (
      session_uid, app, device_id, profile_id, workspace, tier, mode, created_at, updated_at
    ) VALUES ('s', 'bad', 'd', 'p', 'w', 'sidebar', 'self', 't', 't')`).run()).toThrow();
    expect(() => db.prepare(`INSERT INTO sf_agent_link_turns (
      session_uid, generation, seq, role, text, event_id, created_at
    ) VALUES ('missing', 1, 1, 'tool', 'x', 'e', 't')`).run()).toThrow();
    const second = ensureMigrations(db, "control");
    expect(second).toEqual({ applied: 0, version: 83 });
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const storedChecksum = String(db.prepare("SELECT checksum FROM sf_migrations WHERE version = 83").get()?.checksum ?? "");
    expect(storedChecksum).toHaveLength(64);
    const bytes = readFileSync(join(control, "0083_v98_agent_links.sql"), "utf8");
    expect(bytes).toContain("device-scoped agent links");
  });
});

describe("H1 final synchronous commit fence", () => {
  const FP = "fp-h1-fence";
  const notesA = "备注甲机密原文";
  const notesB = "备注乙机密原文";

  it("final async identity wait: five notes mutations plus unbind/clear are caught with zero dispatch; normal and no-notes paths still send once", async () => {
    interface Scenario {
      name: string;
      notes: string[] | undefined;
      mutateNotes?: string[];
      bindingMutation?: "unbind" | "clear";
      expectStatus: "completed" | "rejected" | "uncertain";
      expectReason?: string;
    }
    const scenarios: Scenario[] = [
      { name: "normal-notes", notes: [notesA, notesB], expectStatus: "completed" },
      { name: "normal-no-notes", notes: undefined, expectStatus: "completed" },
      { name: "partial-revoke", notes: [notesA, notesB], mutateNotes: [notesB], expectStatus: "rejected", expectReason: "REVOKED" },
      { name: "full-revoke", notes: [notesA, notesB], mutateNotes: [], expectStatus: "rejected", expectReason: "REVOKED" },
      { name: "equal-length-edit", notes: ["备注甲旧文", "备注乙原文"], mutateNotes: ["备注甲新文", "备注乙原文"], expectStatus: "rejected", expectReason: "REVOKED" },
      { name: "addition", notes: [notesA, notesB], mutateNotes: [notesA, notesB, "备注丙新增"], expectStatus: "rejected", expectReason: "REVOKED" },
      { name: "reorder", notes: [notesA, notesB], mutateNotes: [notesB, notesA], expectStatus: "rejected", expectReason: "REVOKED" },
      { name: "unbind", notes: [notesA, notesB], bindingMutation: "unbind", expectStatus: "uncertain", expectReason: "UNBOUND" },
      { name: "clear", notes: [notesA, notesB], bindingMutation: "clear", expectStatus: "uncertain", expectReason: "CLEARED" },
      { name: "no-notes-unbind", notes: undefined, bindingMutation: "unbind", expectStatus: "uncertain", expectReason: "UNBOUND" },
      { name: "no-notes-clear", notes: undefined, bindingMutation: "clear", expectStatus: "uncertain", expectReason: "CLEARED" },
    ];
    for (const scenario of scenarios) {
      let currentNotes = scenario.notes === undefined ? [] : [...scenario.notes];
      let armed = false;
      let readsAfterArm = 0;
      let notesChecks = 0;
      const entered = deferred<void>();
      const gate = deferred<string | null>();
      const env = createEnv({
        authorize: (ctx) => {
          if (ctx.action === "send" && !armed) armed = true;
          return true;
        },
        authorizeNotes: (ctx, notes) => {
          notesChecks += 1;
          const pending = [...(notes ?? ctx.notes ?? [])];
          if (scenario.notes !== undefined) expect(pending, scenario.name).toEqual(scenario.notes);
          return pending.length === currentNotes.length
            && pending.every((item, index) => item === currentNotes[index]);
        },
      });
      env.service.setIdentityReader(async () => {
        if (armed) {
          readsAfterArm += 1;
          // Allow the pre-dispatch gate to pass; block on the final async identity gate.
          if (readsAfterArm >= 2) {
            armed = false;
            entered.resolve();
            return await gate.promise;
          }
        }
        return FP;
      });
      seedTarget(env.driver);
      await env.service.bindExisting(bindInput({ keepContext: true, identityFingerprint: FP }));
      const pending = env.service.sendTurn({
        sessionUid: "sess-1",
        requestId: `h1-${scenario.name}`,
        text: "正文",
        ...(scenario.notes !== undefined ? { notes: scenario.notes } : {}),
      });
      await entered.promise;
      if (scenario.mutateNotes !== undefined) currentNotes = [...scenario.mutateNotes];
      if (scenario.bindingMutation === "unbind") env.service.unbind("sess-1", 1);
      if (scenario.bindingMutation === "clear") env.service.clear("sess-1", 1);
      gate.resolve(FP);
      const result = await pending;
      expect(result.status, scenario.name).toBe(scenario.expectStatus);
      if (scenario.expectReason !== undefined) {
        expect(result.reason, scenario.name).toBe(scenario.expectReason);
      }
      const expectedSends = scenario.expectStatus === "completed" ? 1 : 0;
      expect(env.driver.count("send"), scenario.name).toBe(expectedSends);
      if (scenario.expectStatus === "completed") {
        expect(result.reply, scenario.name).toBeDefined();
      } else {
        expect(result.reply, scenario.name).toBeUndefined();
        expect(rawText(env.db, "sf_agent_link_requests", "result_json"), scenario.name).not.toContain("reply:");
      }
      if (scenario.notes !== undefined) {
        expect(notesChecks, scenario.name).toBe(scenario.mutateNotes !== undefined || scenario.expectStatus === "completed" ? 2 : 1);
        for (const marker of [...scenario.notes, ...(scenario.mutateNotes ?? [])]) {
          expect(rawText(env.db, "sf_agent_link_turns", "text"), scenario.name).not.toContain(marker);
          expect(rawText(env.db, "sf_agent_link_requests", "result_json"), scenario.name).not.toContain(marker);
        }
      } else {
        expect(notesChecks, scenario.name).toBe(0);
      }
    }
  });

  it("a production-like synchronous notes hook is not awaited: its queued microtask runs only after driver.send is invoked", async () => {
    let armed = false;
    let notesChecks = 0;
    let currentNotes = [notesA, notesB];
    let microtaskRan = false;
    let microtaskAtSendStart: boolean | null = null;
    const env = createEnv({
      authorize: (ctx) => {
        if (ctx.action === "send" && !armed) armed = true;
        return true;
      },
      authorizeNotes: (_ctx, notes) => {
        notesChecks += 1;
        const pending = [...(notes ?? [])];
        if (notesChecks === 2) {
          queueMicrotask(() => {
            microtaskRan = true;
            currentNotes = [];
          });
        }
        return pending.length === currentNotes.length
          && pending.every((item, index) => item === currentNotes[index]);
      },
    });
    env.service.setIdentityReader(() => {
      armed = false;
      return FP;
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true, identityFingerprint: FP }));
    env.driver.sendFn = (input) => {
      microtaskAtSendStart = microtaskRan;
      expect(input.notes).toEqual([notesA, notesB]);
      return { status: "completed", reply: "同步栅栏通过", eventId: "evt-h1-sync" };
    };
    const result = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "h1-sync-hook", text: "正文", notes: [notesA, notesB],
    });
    expect(result).toMatchObject({ status: "completed", reply: "同步栅栏通过" });
    expect(notesChecks).toBe(2);
    expect(microtaskAtSendStart).toBe(false);
    expect(microtaskRan).toBe(true);
  });
});

describe("authorization at the final commit fence and async hook rejections", () => {
  const FP = "fp-fence-identity";
  const notesA = "备注甲机密原文";

  async function flushTurn(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  function trackUnhandledRejections(): { count: () => number; stop: () => void } {
    let count = 0;
    const onUnhandled = (): void => { count += 1; };
    process.on("unhandledRejection", onUnhandled);
    return {
      count: () => count,
      stop: () => { process.off("unhandledRejection", onUnhandled); },
    };
  }

  it("final dispatching identity wait: synchronous send authorization revoked, closed or throwing then stops the call with zero dispatch while controls still send once", async () => {
    const scenarios = ["control", "early", "late-revoked", "late-with-notes", "late-throws"] as const;
    for (const scenario of scenarios) {
      let active = true;
      let sends = 0;
      let sendChecks = 0;
      let notesChecks = 0;
      let intervened = false;
      const started = deferred<void>();
      const gate = deferred<string>();
      const env = createEnv({
        authorize: (ctx) => {
          if (ctx.action === "send") {
            sendChecks += 1;
            if (scenario === "late-throws" && sendChecks >= 2) throw new Error("source session row read failed");
          }
          return active;
        },
        authorizeNotes: () => {
          notesChecks += 1;
          return active;
        },
      });
      env.driver.sendFn = () => {
        sends += 1;
        return { status: "completed", reply: "fence-reply", eventId: "evt-fence" };
      };
      seedTarget(env.driver);
      env.service.setIdentityReader(async () => {
        if (!intervened && scenario.startsWith("late")) {
          const row = env.db.prepare(
            "SELECT COUNT(*) AS n FROM sf_agent_link_requests WHERE status='dispatching'",
          ).get() as { n?: number } | undefined;
          if (row?.n === 1) {
            intervened = true;
            started.resolve();
            await gate.promise;
          }
        }
        return FP;
      });
      await env.service.bindExisting(bindInput({ mode: "direct", keepContext: true, identityFingerprint: FP }));
      if (scenario === "early") active = false;
      const pending = env.service.sendTurn({
        sessionUid: "sess-1",
        requestId: `fence-${scenario}`,
        expectedGeneration: 1,
        text: "fence-secret-body",
        ...(scenario === "late-with-notes" ? { notes: [notesA] } : {}),
      });
      if (scenario.startsWith("late")) {
        await started.promise;
        expect(intervened, scenario).toBe(true);
        expect(sends, scenario).toBe(0);
        active = false;
        gate.resolve(FP);
      }
      const result = await pending;
      if (scenario === "control") {
        expect(result, scenario).toMatchObject({ status: "completed", reply: "fence-reply" });
        expect(result.reply, scenario).toBe("fence-reply");
        expect(sends, scenario).toBe(1);
        // pre-dispatch + synchronous commit fence + post-send reconciliation
        expect(sendChecks, scenario).toBe(3);
        expect(notesChecks, scenario).toBe(0);
      } else {
        expect(result.status, scenario).toBe("rejected");
        expect(result.reason, scenario).toBe("REVOKED");
        expect(result.reply, scenario).toBeUndefined();
        expect(sends, scenario).toBe(0);
        expect(env.service.getBinding("sess-1")?.status, scenario).toBe("revoked");
        expect(rawText(env.db, "sf_agent_link_requests", "result_json"), scenario).not.toContain("fence-reply");
        expect(rawText(env.db, "sf_agent_link_requests", "result_json"), scenario).not.toContain("fence-secret-body");
        expect(rawText(env.db, "sf_agent_link_turns", "text"), scenario).not.toContain("fence-secret-body");
        expect(rawText(env.db, "sf_agent_link_turns", "text"), scenario).not.toContain(notesA);
      }
      if (scenario === "early") expect(sendChecks, scenario).toBe(0);
      if (scenario === "late-revoked" || scenario === "late-throws") expect(sendChecks, scenario).toBe(2);
      if (scenario === "late-with-notes") {
        expect(sendChecks, scenario).toBe(1);
        expect(notesChecks, scenario).toBe(2);
      }
    }
  });

  it("async notes authorization at the fence: rejected, throwing and async-only values are observed with zero dispatch; async-to-sync control sends once", async () => {
    const unhandled = trackUnhandledRejections();
    try {
      interface Case {
        name: string;
        behavior: (call: number) => boolean | Promise<boolean>;
        expectStatus: "completed" | "rejected";
        expectReason?: string;
        expectSends: number;
        expectChecks: number;
        expectBindingStatus: string;
      }
      const cases: Case[] = [
        {
          name: "initial-reject",
          behavior: () => Promise.reject(new Error("notes-initial-reject")),
          expectStatus: "rejected", expectReason: "NOTES_NOT_AUTHORIZED", expectSends: 0, expectChecks: 1, expectBindingStatus: "ready",
        },
        {
          name: "reject-on-final-sync",
          behavior: (call) => call <= 2 ? Promise.resolve(true) : Promise.reject(new Error("notes-final-reject")),
          expectStatus: "rejected", expectReason: "REVOKED", expectSends: 0, expectChecks: 3, expectBindingStatus: "revoked",
        },
        {
          name: "throw-on-final-sync",
          behavior: (call) => {
            if (call <= 2) return Promise.resolve(true);
            throw new Error("notes-final-throw");
          },
          expectStatus: "rejected", expectReason: "REVOKED", expectSends: 0, expectChecks: 3, expectBindingStatus: "revoked",
        },
        {
          name: "async-only-verifier",
          behavior: () => Promise.resolve(true),
          expectStatus: "rejected", expectReason: "REVOKED", expectSends: 0, expectChecks: 3, expectBindingStatus: "revoked",
        },
        {
          name: "async-to-sync-control",
          behavior: (call) => call <= 2 ? Promise.resolve(true) : true,
          expectStatus: "completed", expectSends: 1, expectChecks: 3, expectBindingStatus: "ready",
        },
        {
          name: "plain-sync-control",
          behavior: () => true,
          expectStatus: "completed", expectSends: 1, expectChecks: 2, expectBindingStatus: "ready",
        },
      ];
      for (const entry of cases) {
        let checks = 0;
        let delivered: string[] | null = null;
        const env = createEnv({
          authorize: () => true,
          authorizeNotes: (_ctx, notes) => {
            checks += 1;
            expect(notes, entry.name).toEqual([notesA]);
            return entry.behavior(checks);
          },
        });
        env.driver.sendFn = (input) => {
          delivered = [...input.notes];
          return { status: "completed", reply: "notes-reply", eventId: "evt-notes" };
        };
        seedTarget(env.driver);
        await env.service.bindExisting(bindInput({ keepContext: true }));
        const result = await env.service.sendTurn({
          sessionUid: "sess-1", requestId: `notes-${entry.name}`, expectedGeneration: 1, text: "notes-body", notes: [notesA],
        });
        expect(result.status, entry.name).toBe(entry.expectStatus);
        if (entry.expectReason !== undefined) expect(result.reason, entry.name).toBe(entry.expectReason);
        expect(checks, entry.name).toBe(entry.expectChecks);
        expect(env.driver.count("send"), entry.name).toBe(entry.expectSends);
        expect(env.service.getBinding("sess-1")?.status, entry.name).toBe(entry.expectBindingStatus);
        if (entry.expectStatus === "completed") {
          expect(result.reply, entry.name).toBe("notes-reply");
          expect(delivered, entry.name).toEqual([notesA]);
        } else {
          expect(result.reply, entry.name).toBeUndefined();
          expect(delivered, entry.name).toBeNull();
          expect(rawText(env.db, "sf_agent_link_requests", "result_json"), entry.name).not.toContain("notes-reply");
          expect(rawText(env.db, "sf_agent_link_requests", "result_json"), entry.name).not.toContain(notesA);
          expect(rawText(env.db, "sf_agent_link_turns", "text"), entry.name).not.toContain(notesA);
        }
        await flushTurn();
        expect(unhandled.count(), entry.name).toBe(0);
      }
    } finally {
      unhandled.stop();
    }
  });

  it("a rejecting async identity reader on the synchronous pending-bind probe is observed and never becomes an unhandled rejection", async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const env = createEnv();
      env.service.setIdentityReader(() => Promise.reject(new Error("probe-async-reject")));
      const binding = env.service.bindForNextTurn(pendingInput({ title: "异步探测", identityFingerprint: "fp-kept" }));
      expect(binding).toMatchObject({ sessionUid: "sess-1", nativeId: null, generation: 1, status: "pending" });
      expect(env.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: "fp-kept", generation: 1, broken: false });
      await flushTurn();
      expect(unhandled.count()).toBe(0);
      expect(env.driver.count("create")).toBe(0);
    } finally {
      unhandled.stop();
    }
  });

  it("async authorize: revoked during the final identity wait stops the send, async-only with async identity refuses old authorization, sync-readable identity control sends once", async () => {
    const unhandled = trackUnhandledRejections();
    try {
      {
        let active = true;
        let sends = 0;
        let sendChecks = 0;
        let intervened = false;
        const started = deferred<void>();
        const gate = deferred<string>();
        const env = createEnv({
          authorize: (ctx) => {
            if (ctx.action === "send") {
              sendChecks += 1;
              return Promise.resolve(active);
            }
            return active;
          },
        });
        env.driver.sendFn = () => {
          sends += 1;
          return { status: "completed", reply: "async-auth-reply", eventId: "evt-async" };
        };
        seedTarget(env.driver);
        env.service.setIdentityReader(async () => {
          if (!intervened) {
            const row = env.db.prepare(
              "SELECT COUNT(*) AS n FROM sf_agent_link_requests WHERE status='dispatching'",
            ).get() as { n?: number } | undefined;
            if (row?.n === 1) {
              intervened = true;
              started.resolve();
              await gate.promise;
            }
          }
          return "fp-async-revoked";
        });
        await env.service.bindExisting(bindInput({ mode: "direct", keepContext: true, identityFingerprint: "fp-async-revoked" }));
        const pending = env.service.sendTurn({
          sessionUid: "sess-1", requestId: "async-auth-revoked", expectedGeneration: 1, text: "async-auth-body",
        });
        await started.promise;
        expect(intervened).toBe(true);
        expect(sends).toBe(0);
        active = false;
        gate.resolve("fp-async-revoked");
        const result = await pending;
        expect(result).toMatchObject({ status: "rejected", reason: "REVOKED" });
        expect(result.reply).toBeUndefined();
        expect(sends).toBe(0);
        expect(sendChecks).toBe(2);
        expect(env.service.getBinding("sess-1")?.status).toBe("revoked");
        expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("async-auth-body");
        expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("async-auth-reply");
        await flushTurn();
        expect(unhandled.count()).toBe(0);
      }

      {
        let sends = 0;
        let sendChecks = 0;
        const env = createEnv({
          authorize: (ctx) => {
            if (ctx.action === "send") {
              sendChecks += 1;
              return Promise.resolve(true);
            }
            return true;
          },
        });
        env.driver.sendFn = () => {
          sends += 1;
          return { status: "completed", reply: "must-not-send", eventId: "evt-no" };
        };
        seedTarget(env.driver);
        env.service.setIdentityReader(async () => "fp-async-only");
        await env.service.bindExisting(bindInput({ mode: "direct", keepContext: true, identityFingerprint: "fp-async-only" }));
        const result = await env.service.sendTurn({
          sessionUid: "sess-1", requestId: "async-only-refuse", expectedGeneration: 1, text: "async-only-body",
        });
        expect(result).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        expect(result.reply).toBeUndefined();
        expect(sends).toBe(0);
        expect(sendChecks).toBe(2);
        expect(env.service.getBinding("sess-1")).toMatchObject({ status: "ready", generation: 1 });
        expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("must-not-send");
        await flushTurn();
        expect(unhandled.count()).toBe(0);
      }

      {
        let sends = 0;
        let sendChecks = 0;
        const env = createEnv({
          authorize: (ctx) => {
            if (ctx.action === "send") {
              sendChecks += 1;
              return Promise.resolve(true);
            }
            return true;
          },
        });
        env.driver.sendFn = () => {
          sends += 1;
          return { status: "completed", reply: "async-auth-sync-identity", eventId: "evt-ok" };
        };
        seedTarget(env.driver);
        env.service.setIdentityReader(() => "fp-sync-readable");
        await env.service.bindExisting(bindInput({ mode: "direct", keepContext: true, identityFingerprint: "fp-sync-readable" }));
        const result = await env.service.sendTurn({
          sessionUid: "sess-1", requestId: "async-auth-ok", expectedGeneration: 1, text: "async-auth-ok-body",
        });
        expect(result).toMatchObject({ status: "completed", reply: "async-auth-sync-identity" });
        expect(sends).toBe(1);
        expect(sendChecks).toBe(3);
        await flushTurn();
        expect(unhandled.count()).toBe(0);
      }

      {
        let sends = 0;
        let sendChecks = 0;
        const env = createEnv({
          authorize: (ctx) => {
            if (ctx.action === "send") {
              sendChecks += 1;
              return sendChecks === 1 ? true : Promise.reject(new Error("fence-auth-reject"));
            }
            return true;
          },
        });
        env.driver.sendFn = () => {
          sends += 1;
          return { status: "completed", reply: "fence-reject-reply", eventId: "evt-rej" };
        };
        seedTarget(env.driver);
        await env.service.bindExisting(bindInput({ keepContext: true }));
        const result = await env.service.sendTurn({
          sessionUid: "sess-1", requestId: "fence-auth-reject", expectedGeneration: 1, text: "fence-auth-reject-body",
        });
        expect(result).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        expect(result.reply).toBeUndefined();
        expect(sends).toBe(0);
        expect(sendChecks).toBe(2);
        expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("fence-reject-reply");
        await flushTurn();
        expect(unhandled.count()).toBe(0);
      }
    } finally {
      unhandled.stop();
    }
  });
});

describe("tier selection", () => {
  it("recommends only the first verified tier and never skips an unproven higher tier", () => {
    expect(recommendLinkTier(caps({ tiers: { sidebar: "available", background: "available" } }))).toEqual({
      tier: "sidebar", evidence: "available", blockedBy: null, reason: "available",
    });
    expect(recommendLinkTier(caps({ tiers: { sidebar: "unsupported", background: "available" } }))).toMatchObject({
      tier: "background", reason: "available",
    });
    expect(recommendLinkTier(caps({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "available" },
    }))).toMatchObject({ tier: "task" });
    for (const evidence of ["unknown", "offline", "auth", "setup"] as const) {
      expect(recommendLinkTier(caps({
        tiers: { sidebar: evidence, background: "available", task: "available", connector: "available" },
      }))).toEqual({ tier: null, evidence, blockedBy: "sidebar", reason: "blocked" });
    }
    expect(recommendLinkTier(caps({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "setup" },
    }))).toEqual({ tier: null, evidence: "setup", blockedBy: "connector", reason: "blocked" });
    expect(recommendLinkTier(caps({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "available" },
    }))).toMatchObject({ tier: "connector" });
    expect(recommendLinkTier(caps({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "unsupported" },
    }))).toEqual({ tier: null, evidence: "unsupported", blockedBy: null, reason: "none" });
  });

  it("records explicit selection separately and never changes tier during delivery", async () => {
    const env = createEnv({}, caps({
      tiers: { sidebar: "available", background: "available", task: "available", connector: "setup" },
      models: ["m1"],
    }));
    seedTarget(env.driver);
    const binding = await env.service.bindExisting(bindInput({
      tier: "background", mode: "command", model: "m1", keepContext: true,
    }));
    expect(binding).toMatchObject({
      generation: 1, tier: "background", mode: "command", model: "m1", status: "ready",
    });
    expect(binding.verification?.tiers.background).toBe("available");
    await expect(env.service.bindExisting(bindInput({
      sessionUid: "sess-unverified", nativeId: "nat-1", tier: "connector",
    }))).rejects.toMatchObject({ code: "TIER_NOT_AVAILABLE" });
    let tierError: unknown;
    try {
      env.service.bindForNextTurn(pendingInput({ sessionUid: "sess-unverified", tier: "connector" }));
    } catch (error) { tierError = error; }
    expect(tierError).toMatchObject({ code: "TIER_NOT_AVAILABLE" });

    env.driver.capabilities = caps({
      tiers: { sidebar: "available", background: "unsupported", task: "available", connector: "setup" },
      models: ["m1"],
    });
    const blocked = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-blocked", text: "你好" });
    expect(blocked).toMatchObject({ status: "rejected", reason: "TIER_UNSUPPORTED" });
    expect(env.driver.count("send")).toBe(0);
    expect(env.driver.count("create")).toBe(0);
    const afterBlock = env.service.getBinding("sess-1")!;
    expect(afterBlock.tier).toBe("background");
    expect(afterBlock.mode).toBe("command");
    expect(afterBlock.status).toBe("unsupported");

    env.driver.capabilities = caps({
      tiers: { sidebar: "available", background: "available", task: "available", connector: "setup" },
      models: ["m1"],
    });
    const completed = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-ok", text: "继续" });
    expect(completed.status).toBe("completed");
    const sendCall = env.driver.callsOf<{ model?: string }>("send")[0]!;
    expect(sendCall.model).toBe("m1");
    expect(env.service.getBinding("sess-1")).toMatchObject({ tier: "background", mode: "command", model: "m1" });
  });
});

describe("binding and scope verification", () => {
  it("binds existing targets only after exact device/profile/workspace/nativeId verification", async () => {
    const { db, driver, service } = createEnv({}, caps({ models: ["m1"] }));
    seedTarget(driver);
    await expect(service.bindExisting(bindInput({ tier: "connector" }))).rejects.toMatchObject({ code: "TIER_NOT_AVAILABLE" });
    await expect(service.bindExisting(bindInput({ model: "m2" }))).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    await expect(service.bindExisting(bindInput({ sessionUid: "no-driver", deviceId: "dev-X" })))
      .rejects.toMatchObject({ code: "DRIVER_UNAVAILABLE" });

    driver.inspectFn = () => ({ status: "ready", target: target("nat-1", { ...SCOPE, workspace: "/ws/other" }) });
    await expect(service.bindExisting(bindInput())).rejects.toMatchObject({ code: "TARGET_MISMATCH" });
    driver.inspectFn = () => ({ status: "ready", target: target("nat-other") });
    await expect(service.bindExisting(bindInput())).rejects.toMatchObject({ code: "TARGET_MISMATCH" });
    for (const status of ["deleted", "archived", "busy", "auth", "offline", "unknown", "unsupported"] as const) {
      driver.inspectFn = () => ({ status });
      await expect(service.bindExisting(bindInput())).rejects.toMatchObject({ code: `TARGET_${status.toUpperCase()}` });
    }
    expect(service.getBinding("sess-1")).toBeNull();

    driver.inspectFn = undefined;
    const binding = await service.bindExisting(bindInput({ keepContext: true, model: "m1" }));
    expect(binding).toMatchObject({
      sessionUid: "sess-1", app: "dsh", deviceId: "dev-A", profileId: "acct-1", workspace: "/ws/a",
      nativeId: "nat-1", title: "原会话", generation: 1, tier: "sidebar", mode: "self", model: "m1",
      keepContext: true, status: "ready",
    });
    expect(binding.verification?.tiers.sidebar).toBe("available");
    expect(binding.lastVerifiedAt).toBeTruthy();
    expect(service.getBinding("sess-1")?.nativeId).toBe("nat-1");
    expect(service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 1, status: "active", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);

    // One target actively bound by one session; one working session only one active binding.
    await expect(service.bindExisting(bindInput({ sessionUid: "sess-2" })))
      .rejects.toMatchObject({ code: "TARGET_CLAIMED" });
    seedTarget(driver, "nat-2");
    await expect(service.bindExisting(bindInput({ sessionUid: "sess-1", nativeId: "nat-2" })))
      .rejects.toMatchObject({ code: "ALREADY_BOUND" });

    // Multiple sessions may bind different targets (room for multiple targets without shared identity).
    seedTarget(driver, "nat-3");
    const other = await service.bindExisting(bindInput({ sessionUid: "sess-3", nativeId: "nat-3" }));
    expect(other).toMatchObject({ nativeId: "nat-3", generation: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets WHERE status='active'").get()?.n).toBe(2);
  });

  it("prevents self and multi-hop loopback before any external inspect", async () => {
    const { driver, service } = createEnv();
    seedTarget(driver, "sess-b");
    const before = driver.count("inspect");
    await expect(service.bindExisting(bindInput({ sessionUid: "self-1", nativeId: "self-1" })))
      .rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.count("inspect")).toBe(before);
    await service.bindExisting(bindInput({ sessionUid: "sess-a", nativeId: "sess-b" }));
    seedTarget(driver, "sess-c");
    await service.bindExisting(bindInput({ sessionUid: "sess-b", nativeId: "sess-c" }));
    const inspectBefore = driver.count("inspect");
    seedTarget(driver, "sess-a");
    await expect(service.bindExisting(bindInput({ sessionUid: "sess-c", nativeId: "sess-a" })))
      .rejects.toMatchObject({ code: "LOOPBACK" });
    expect(driver.count("inspect")).toBe(inspectBefore);
    expect(service.getBinding("sess-c")).toBeNull();
  });

  it("never treats a missing or incomplete list as deletion proof", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    env.driver.listFn = () => ({ targets: [], complete: false });
    env.driver.count("create");
    const sent = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "还在吗" });
    expect(sent.status).toBe("completed");
    expect(env.driver.count("create")).toBe(0);
    expect(env.driver.count("list")).toBe(0);
    const verified = await env.service.verifyBinding("sess-1");
    expect(verified).toMatchObject({ status: "ready", target: { nativeId: "nat-1" } });
    expect(env.service.getBinding("sess-1")).toMatchObject({ nativeId: "nat-1", status: "ready", generation: 1 });
  });
});

describe("pending binding and first turn", () => {
  it("keeps an empty target until the first send, creates exactly once, and preserves verbatim input", async () => {
    const actions: string[] = [];
    const env = createEnv(
      { authorize: async (ctx) => { actions.push(ctx.action); return true; } },
      caps({ models: ["m1"] }),
    );
    const binding = env.service.bindForNextTurn(pendingInput({ title: "新会话", model: "m1", keepContext: true }));
    expect(binding).toMatchObject({
      sessionUid: "sess-1", nativeId: null, title: "新会话", generation: 1, status: "pending", keepContext: true,
    });
    expect(env.service.listTargets("sess-1")).toEqual([]);
    expect(env.driver.count("create")).toBe(0);
    expect(env.driver.count("inspect")).toBe(0);
    expect(actions).toEqual([]);

    const raw = "  第一句\n中文🙂  \n";
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: raw });
    expect(r1.status).toBe("completed");
    expect(r1.reply).toBe(`reply:${raw}`);
    expect(r1.generation).toBe(2);
    expect(r1.target).toMatchObject({ nativeId: "nat-1", title: "新会话" });
    // "create" is authorized before dispatch and re-checked synchronously at its commit fence
    // (async-only hooks: the fence re-check is the last async step); "send" is authorized
    // before dispatch and re-checked at its commit fence, then reconciled once after return.
    expect(actions).toEqual(["create", "create", "send", "send", "send"]);
    expect(env.driver.count("create")).toBe(1);
    const createCall = env.driver.callsOf<{ title: string; requestId: string; model?: string }>("create")[0]!;
    expect(createCall).toMatchObject({ title: "新会话", model: "m1", requestId: "agent-link-create:sess-1:1:2" });
    const firstSend = env.driver.callsOf<{ text: string; history: LinkTurn[]; notes: string[]; model?: string }>("send")[0]!;
    expect(firstSend.text).toBe(raw);
    expect(firstSend.history).toEqual([]);
    expect(firstSend.notes).toEqual([]);
    expect(firstSend.model).toBe("m1");
    expect(firstSend.text).not.toContain("新会话");

    const afterFirst = env.service.getBinding("sess-1")!;
    expect(afterFirst).toMatchObject({ nativeId: "nat-1", generation: 2, status: "ready", title: "新会话" });
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 2, status: "active", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);
    const turns = env.db.prepare("SELECT seq, role, text, event_id AS eventId, generation FROM sf_agent_link_turns WHERE session_uid='sess-1' ORDER BY seq").all();
    expect(turns).toEqual([
      { seq: 1, role: "user", text: raw, eventId: "r1#user", generation: 2 },
      { seq: 2, role: "assistant", text: `reply:${raw}`, eventId: "evt-2", generation: 2 },
    ]);

    const r2 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "第二句" });
    expect(r2.status).toBe("completed");
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.count("inspect")).toBe(1);
    const secondSend = env.driver.callsOf<{ text: string; history: LinkTurn[]; requestId: string }>("send")[1]!;
    expect(secondSend.text).toBe("第二句");
    // The newly created native session now owns its history: persistent turns do not resend it.
    expect(secondSend.history).toEqual([]);
    expect(env.service.getBinding("sess-1")?.generation).toBe(2);

    // No retention: no turn text and no reply plaintext in any persisted receipt.
    const env2 = createEnv();
    env2.service.bindForNextTurn(pendingInput({ sessionUid: "sess-2", title: "不留", keepContext: false }));
    const secretInput = "secret-input-xyz";
    const secretReply = "secret-reply-xyz";
    env2.driver.sendFn = () => ({ status: "completed", reply: secretReply, eventId: "ev-secret" });
    const r3 = await env2.service.sendTurn({ sessionUid: "sess-2", requestId: "r-nr", text: secretInput });
    expect(r3).toMatchObject({ status: "completed", reply: secretReply });
    expect(env2.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env2.db, "sf_agent_link_requests", "result_json")).not.toContain(secretReply);
    expect(rawText(env2.db, "sf_agent_link_requests", "result_json")).not.toContain(secretInput);
    expect(rawText(env2.db, "sf_agent_link_turns", "text")).not.toContain(secretInput);
    const replay = await env2.service.sendTurn({ sessionUid: "sess-2", requestId: "r-nr", text: secretInput });
    expect(replay).toMatchObject({ status: "completed" });
    expect(replay.reply).toBeUndefined();
    expect(env2.driver.count("send")).toBe(1);
  });
});

describe("context, notes and privacy", () => {
  it("separates current turn from a length-limited plain-text history and marks truncation", async () => {
    const env = createEnv(
      { maxInputChars: 10, maxContextChars: 6, maxContextTurns: 2 },
      caps({ tiers: { sidebar: "available", task: "available" } }),
    );
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ tier: "task", keepContext: true }));
    env.driver.sendFn = (input) => ({ status: "completed", reply: input.requestId, eventId: `e-${input.requestId}` });
    await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "aa" });
    await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "bb" });
    const r3 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "cc" });
    expect(r3.status).toBe("completed");
    expect(r3.contextTruncated).toBe(true);
    expect(r3.notice).toBe(CONTEXT_TRUNCATED_NOTICE);
    const sendCall = env.driver.callsOf<{ text: string; history: LinkTurn[] }>("send")[2]!;
    expect(sendCall.text).toBe("cc");
    expect(sendCall.history).toEqual([
      { role: "user", text: "bb", eventId: "r2#user" },
      { role: "assistant", text: "r2", eventId: "e-r2" },
    ]);
    expect(sendCall.history.some((turn) => turn.text === "cc")).toBe(false);
    const maxText = "1234567890";
    const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-max", text: maxText });
    expect(ok.status).toBe("completed");
    expect(env.driver.callsOf<{ text: string }>("send").at(-1)!.text).toBe(maxText);
    await expect(env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-too-long", text: "12345678901" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    const spaced = " \n🙂\n ";
    const exact = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-space", text: spaced });
    expect(exact.status).toBe("completed");
    expect(env.driver.callsOf<{ text: string }>("send").at(-1)!.text).toBe(spaced);
    expect(env.driver.callsOf<{ text: string }>("send").at(-1)!.text.length).toBe(spaced.length);
  });

  it("forwards only plain conversation fields and never system/tool/title/host data", async () => {
    const env = createEnv({}, caps({ tiers: { sidebar: "available", task: "available" } }));
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ tier: "task", keepContext: true }));
    env.driver.sendFn = () => ({
      status: "completed", reply: "safe-reply", eventId: "ev-safe",
      ...({ toolCalls: [{ name: "shell" }], system: "host-secret", title: "标题注入", reasoning: "hidden" } as any),
    });
    const input = {
      sessionUid: "sess-1", requestId: "r1", text: "普通正文",
      title: "不应发送的标题", system: "不应发送", toolResults: ["不应发送"], stage: "host",
    } as any;
    const r1 = await env.service.sendTurn(input);
    expect(r1.status).toBe("completed");
    expect(r1.reply).toBe("safe-reply");
    const sendPayload = env.driver.callsOf<Record<string, unknown>>("send")[0]!;
    expect(Object.keys(sendPayload).sort()).toEqual(["history", "notes", "requestId", "target", "text"]);
    expect(JSON.stringify(sendPayload)).not.toContain("不应发送");
    const storedTurns = env.db.prepare("SELECT role, text, event_id AS eventId FROM sf_agent_link_turns ORDER BY seq").all();
    expect(storedTurns).toEqual([
      { role: "user", text: "普通正文", eventId: "r1#user" },
      { role: "assistant", text: "safe-reply", eventId: "ev-safe" },
    ]);
    const r2 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "下一句" });
    expect(r2.status).toBe("completed");
    const secondHistory = env.driver.callsOf<{ history: LinkTurn[] }>("send")[1]!.history;
    expect(secondHistory).toEqual([
      { role: "user", text: "普通正文", eventId: "r1#user" },
      { role: "assistant", text: "safe-reply", eventId: "ev-safe" },
    ]);
    for (const turn of secondHistory) expect(Object.keys(turn).sort()).toEqual(["eventId", "role", "text"]);
    expect(() => env.db.prepare(`INSERT INTO sf_agent_link_turns (
      session_uid, generation, seq, role, text, event_id, created_at
    ) VALUES ('sess-1', 1, 99, 'system', 'hidden', 'e', 't')`).run()).toThrow();
  });

  it("rejects non-empty history/notes when context=false, yet plain text still works", async () => {
    const env = createEnv({}, caps({ context: false }));
    env.service.bindForNextTurn(pendingInput({ keepContext: true }));
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "纯文本" });
    expect(r1.status).toBe("completed");
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:纯文本");
    const callsBefore = env.driver.calls.length;
    const r2 = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r2", text: "带备注", notes: ["授权备注"],
    });
    expect(r2).toMatchObject({ status: "rejected", reason: "CONTEXT_UNSUPPORTED" });
    expect(env.driver.calls.filter((call) => call.method !== "observe").length).toBe(callsBefore);
    const plainSecond = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "第二轮" });
    expect(plainSecond.status).toBe("completed");
    expect(env.driver.callsOf<{ history: LinkTurn[] }>("send")[1]!.history).toEqual([]);
    // Persistent sessions keep their own history, so a context=false backend still continues.
    const env2 = createEnv();
    seedTarget(env2.driver);
    await env2.service.bindExisting(bindInput({ keepContext: true }));
    await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "先存一条" });
    env2.driver.capabilities = caps({ context: false });
    const continued = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "再发" });
    expect(continued.status).toBe("completed");
    expect(env2.driver.callsOf<{ history: LinkTurn[] }>("send")[1]!.history).toEqual([]);
    // A confirmed deletion needs the retained history. Without context support it must refuse
    // BEFORE creating a replacement and keep the binding on the deleted target.
    env2.driver.targets.delete("nat-1");
    const callsBeforeReplacement = env2.driver.calls.length;
    const blocked = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "不能恢复" });
    expect(blocked).toMatchObject({ status: "rejected", reason: "CONTEXT_UNSUPPORTED" });
    expect(env2.driver.count("create")).toBe(0);
    expect(env2.driver.calls.length).toBe(callsBeforeReplacement + 1); // inspect only
    expect(env2.service.getBinding("sess-1")).toMatchObject({
      status: "deleted", nativeId: "nat-1", generation: 1, keepContext: true,
    });
    // Once context can be carried, the next send creates once and receives the approved history.
    env2.driver.capabilities = caps();
    const restored = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r4", text: "恢复" });
    expect(restored).toMatchObject({ status: "completed", generation: 2 });
    expect(env2.driver.count("create")).toBe(1);
    const restoreSend = env2.driver.callsOf<{ text: string; history: LinkTurn[] }>("send").at(-1)!;
    expect(restoreSend.text).toBe("恢复");
    expect(restoreSend.history).toEqual([
      { role: "user", text: "先存一条", eventId: "r1#user" },
      { role: "assistant", text: "reply:先存一条", eventId: "evt-1" },
    ]);
  });

  it("independently re-checks notes authorization for every send and never stores notes", async () => {
    let allowNotes = true;
    const notesCalls: string[] = [];
    const env = createEnv({
      authorizeNotes: (ctx) => { notesCalls.push(ctx.action); return allowNotes; },
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    const r1 = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r1", text: "正文", notes: ["独立备注"],
    });
    expect(r1.status).toBe("completed");
    expect(notesCalls).toEqual(["notes", "notes"]);
    expect(env.driver.callsOf<{ notes: string[] }>("send")[0]!.notes).toEqual(["独立备注"]);
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("独立备注");
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("独立备注");
    allowNotes = false;
    const callsBefore = env.driver.calls.length;
    const r2 = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r2", text: "正文", notes: ["再查"],
    });
    expect(r2).toMatchObject({ status: "rejected", reason: "NOTES_NOT_AUTHORIZED" });
    expect(notesCalls).toEqual(["notes", "notes", "notes"]);
    expect(env.driver.calls.length).toBe(callsBefore);
    expect(env.service.getBinding("sess-1")?.status).toBe("ready");
    const r3 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "无备注" });
    expect(r3.status).toBe("completed");
    expect(notesCalls).toEqual(["notes", "notes", "notes"]);

    const envNoHook = createEnv();
    seedTarget(envNoHook.driver);
    await envNoHook.service.bindExisting(bindInput());
    const noHookCallsBefore = envNoHook.driver.calls.length;
    const denied = await envNoHook.service.sendTurn({
      sessionUid: "sess-1", requestId: "r1", text: "正文", notes: ["没有授权钩子"],
    });
    expect(denied).toMatchObject({ status: "rejected", reason: "NOTES_NOT_AUTHORIZED" });
    expect(envNoHook.driver.calls.length).toBe(noHookCallsBefore);
  });

  it("re-checks notes after a pending create and refuses to dispatch revoked notes", async () => {
    let notesAllowed = true;
    let notesChecks = 0;
    let sentNotes: string[] | null = null;
    const env = createEnv({
      authorize: () => true,
      authorizeNotes: () => { notesChecks += 1; return notesAllowed; },
    });
    const createGate = deferred<LinkTarget>();
    let createEntered = false;
    env.driver.createFn = () => { createEntered = true; return createGate.promise; };
    env.driver.sendFn = (input) => {
      sentNotes = [...input.notes];
      return { status: "completed", reply: "should-not-send", eventId: "ev-notes-leak" };
    };
    env.service.bindForNextTurn(pendingInput({ title: "备注撤权", keepContext: true }));
    const pending = env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-notes-revoked", text: "正文", notes: ["机密备注正文"],
    });
    await until(() => createEntered);
    notesAllowed = false;
    createGate.resolve(target("nat-notes", SCOPE, "备注撤权"));
    const denied = await pending;
    expect(denied).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(denied.reply).toBeUndefined();
    // The notes hook runs before dispatch, again at the create commit fence, and again at
    // the send commit fence (the revocation above happens while create is in flight).
    expect(notesChecks).toBe(3);
    expect(env.driver.count("send")).toBe(0);
    expect(sentNotes).toBeNull();
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "revoked", nativeId: null, generation: 3, createUnknown: false,
    });
    expect(env.service.listTargets("sess-1")).toEqual([]);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("机密备注正文");
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("机密备注正文");
  });

  it("dispatches notes when authorization remains valid across pending create", async () => {
    let notesChecks = 0;
    let sentNotes: string[] | null = null;
    const env = createEnv({
      authorize: () => true,
      authorizeNotes: () => { notesChecks += 1; return true; },
    });
    const createGate = deferred<LinkTarget>();
    let createEntered = false;
    env.driver.createFn = () => { createEntered = true; return createGate.promise; };
    env.driver.sendFn = (input) => {
      sentNotes = [...input.notes];
      return { status: "completed", reply: "ok", eventId: "ev-notes-ok" };
    };
    env.service.bindForNextTurn(pendingInput({ title: "备注正常", keepContext: true }));
    const pending = env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-notes-ok", text: "正文", notes: ["机密备注正文"],
    });
    await until(() => createEntered);
    createGate.resolve(target("nat-notes-ok", SCOPE, "备注正常"));
    const done = await pending;
    expect(done).toMatchObject({ status: "completed", reply: "ok", generation: 2 });
    expect(notesChecks).toBe(3);
    expect(env.driver.count("send")).toBe(1);
    expect(sentNotes).toEqual(["机密备注正文"]);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 2, nativeId: "nat-notes-ok",
    });
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("机密备注正文");
  });

  it("passes the exact pending notes array to both authorization checks and skips authorization for empty notes", async () => {
    const seenContext: Array<readonly string[] | undefined> = [];
    const seenArg: Array<readonly string[] | undefined> = [];
    const env = createEnv({
      authorize: () => true,
      authorizeNotes: (ctx, notes) => {
        seenContext.push(ctx.notes === undefined ? undefined : [...ctx.notes]);
        seenArg.push(notes === undefined ? undefined : [...notes]);
        return true;
      },
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const withNotes = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-exact-notes", text: "正文", notes: ["备注甲原文", "备注乙原文"],
    });
    expect(withNotes).toMatchObject({ status: "completed", reply: "reply:正文" });
    expect(seenContext).toEqual([["备注甲原文", "备注乙原文"], ["备注甲原文", "备注乙原文"]]);
    expect(seenArg).toEqual([["备注甲原文", "备注乙原文"], ["备注甲原文", "备注乙原文"]]);
    expect(env.driver.callsOf<{ notes: string[] }>("send")[0]!.notes).toEqual(["备注甲原文", "备注乙原文"]);
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("备注甲原文");
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("备注甲原文");

    const noNotes = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-no-notes", text: "无备注" });
    expect(noNotes.status).toBe("completed");
    expect(seenContext).toEqual([["备注甲原文", "备注乙原文"], ["备注甲原文", "备注乙原文"]]);
    expect(seenArg).toEqual([["备注甲原文", "备注乙原文"], ["备注甲原文", "备注乙原文"]]);
  });

  it("rejects partial revoke, content change, full revoke and additions between the two notes checks with zero dispatch", async () => {
    const scenarios: Array<{ name: string; initial: string[]; currentAtFinal: string[] }> = [
      { name: "partial-revoke", initial: ["备注甲原文", "备注乙原文"], currentAtFinal: ["备注乙原文"] },
      { name: "content-change", initial: ["备注甲旧文"], currentAtFinal: ["备注甲新文"] },
      { name: "full-revoke", initial: ["备注甲原文", "备注乙原文"], currentAtFinal: [] },
      { name: "addition", initial: ["备注甲原文"], currentAtFinal: ["备注甲原文", "备注丙新增"] },
    ];
    for (const scenario of scenarios) {
      let checks = 0;
      const env = createEnv({
        authorize: () => true,
        authorizeNotes: (ctx, notes) => {
          checks += 1;
          const pending = [...(notes ?? ctx.notes ?? [])];
          expect(pending).toEqual(scenario.initial);
          const allowed = checks === 1 ? scenario.initial : scenario.currentAtFinal;
          return pending.length === allowed.length
            && pending.every((item, index) => item === allowed[index]);
        },
      });
      seedTarget(env.driver);
      await env.service.bindExisting(bindInput({ keepContext: true }));
      const rejected = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: `r-${scenario.name}`, text: "正文", notes: scenario.initial,
      });
      expect(rejected, scenario.name).toMatchObject({ status: "rejected", reason: "REVOKED" });
      expect(checks, scenario.name).toBe(2);
      expect(env.driver.count("send"), scenario.name).toBe(0);
      expect(env.driver.count("create"), scenario.name).toBe(0);
      expect(env.service.getBinding("sess-1")?.status, scenario.name).toBe("revoked");
      const stored = rawText(env.db, "sf_agent_link_requests", "result_json");
      const turns = rawText(env.db, "sf_agent_link_turns", "text");
      for (const note of [...scenario.initial, ...scenario.currentAtFinal]) {
        expect(stored, scenario.name).not.toContain(note);
        expect(turns, scenario.name).not.toContain(note);
      }
    }
  });
});

describe("idempotency, concurrency and restarts", () => {
  it("persists requestId idempotency across repeats and conflicting payloads", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    const first = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "你好" });
    expect(first.status).toBe("completed");
    expect(first.reply).toBe("reply:你好");
    expect(env.driver.count("send")).toBe(1);
    const repeated = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "你好" });
    expect(repeated).toMatchObject({ status: "completed", reply: "reply:你好", generation: 1 });
    expect(env.driver.count("send")).toBe(1);
    for (const patch of [
      { sessionUid: "sess-1", requestId: "r1", text: "不同" },
      { sessionUid: "sess-1", requestId: "r1", text: "你好", notes: ["不同"] },
      { sessionUid: "sess-2", requestId: "r1", text: "你好" },
    ]) {
      const conflict = await env.service.sendTurn(patch);
      expect(conflict).toMatchObject({ status: "rejected", reason: "REQUEST_CONFLICT" });
    }
    expect(env.driver.count("send")).toBe(1);

    // Restart: reopen the same database file; replay is served from the ledger, not the driver.
    const path = env.path;
    env.db.close();
    openDbs.pop();
    const reopened = openSqlite(path);
    openDbs.push(reopened);
    const restarted = makeService(reopened);
    restarted.registerDriver(env.driver);
    expect(restarted.getBinding("sess-1")).toMatchObject({ nativeId: "nat-1", generation: 1, tier: "sidebar" });
    const replay = await restarted.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "你好" });
    expect(replay).toMatchObject({ status: "completed", reply: "reply:你好", generation: 1 });
    expect(env.driver.count("send")).toBe(1);
  });

  it("prevents concurrent preemption with one atomic in-flight owner", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    const gate = deferred<LinkResult>();
    env.driver.sendFn = () => gate.promise;
    const firstPromise = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "one" });
    await until(() => env.driver.count("send") === 1);
    const second = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "two" });
    expect(second).toMatchObject({ status: "rejected", reason: "BUSY" });
    const duplicate = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "one" });
    expect(duplicate).toMatchObject({ status: "uncertain", reason: "IN_FLIGHT" });
    expect(env.driver.count("send")).toBe(1);
    gate.resolve({ status: "completed", reply: "done", eventId: "ev-done" });
    const first = await firstPromise;
    expect(first).toMatchObject({ status: "completed", reply: "done" });
    const replay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "one" });
    expect(replay).toMatchObject({ status: "completed", reply: "done" });
    const busyReplay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "two" });
    expect(busyReplay).toMatchObject({ status: "rejected", reason: "BUSY" });
    expect(env.driver.count("send")).toBe(1);
    env.driver.sendFn = undefined;
    const third = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "three" });
    expect(third.status).toBe("completed");
    expect(env.driver.count("send")).toBe(2);
  });

  it("reports uncertain results honestly and never automatically resends them", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    env.driver.sendFn = () => { throw new Error("connection reset"); };
    const failed = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "发出去没" });
    expect(failed).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "unknown", nativeId: "nat-1" });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    const retry = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "发出去没" });
    expect(retry).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(env.driver.count("send")).toBe(1);

    env.driver.sendFn = () => ({ status: "uncertain", reply: "unverified-reply", eventId: "ev-unknown", reason: "TIMEOUT" });
    const uncertain = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "二" });
    expect(uncertain).toMatchObject({ status: "uncertain", reason: "TIMEOUT" });
    expect(uncertain.reply).toBeUndefined();
    expect(uncertain.eventId).toBeUndefined();
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("unverified-reply");

    env.driver.sendFn = () => ({ status: "rejected", reason: "TARGET_SAID_NO" });
    const rejected = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "三" });
    expect(rejected).toMatchObject({ status: "rejected", reason: "TARGET_SAID_NO" });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);

    env.driver.sendFn = () => ({ status: "completed", reply: 123 as any });
    const invalid = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r4", text: "四" });
    expect(invalid).toMatchObject({ status: "uncertain", reason: "RESULT_INVALID" });
    expect(invalid.reply).toBeUndefined();
    const sends = env.driver.count("send");
    const invalidRetry = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r4", text: "四" });
    expect(invalidRetry).toMatchObject({ status: "uncertain", reason: "RESULT_INVALID" });
    expect(env.driver.count("send")).toBe(sends);

    env.driver.sendFn = undefined;
    const fresh = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r5", text: "新的一轮" });
    expect(fresh.status).toBe("completed");
  });

  it("recovers a crash-interrupted dispatch as uncertain, advances generation and discards late replies", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const gate = deferred<LinkResult>();
    env.driver.sendFn = () => gate.promise;
    const inFlight = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-crash", text: "崩溃前" });
    await until(() => env.driver.count("send") === 1);

    // Simulate a new process opening the same database file on a fresh connection while the
    // old promise is still unresolved.
    const restartedDb = openSqlite(env.path);
    openDbs.push(restartedDb);
    const restarted = makeService(restartedDb);
    restarted.registerDriver(env.driver);
    expect(restarted.getBinding("sess-1")).toMatchObject({ generation: 2, status: "unknown", nativeId: "nat-1" });
    const retried = await restarted.sendTurn({ sessionUid: "sess-1", requestId: "r-crash", text: "崩溃前" });
    expect(retried).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN", generation: 1 });
    expect(env.driver.count("send")).toBe(1);

    gate.resolve({ status: "completed", reply: "late-secret", eventId: "ev-late" });
    const late = await inFlight;
    expect(late.status).toBe("uncertain");
    expect(late.reply).toBeUndefined();
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("late-secret");
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);

    env.driver.sendFn = undefined;
    const next = await restarted.sendTurn({ sessionUid: "sess-1", requestId: "r-after", text: "重启后" });
    expect(next.status).toBe("completed");
    expect(next.generation).toBe(2);
    const nextSend = env.driver.callsOf<{ history: LinkTurn[] }>("send").at(-1)!;
    expect(nextSend.history).toEqual([]);
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("late-secret");
  });

  it("shares in-flight ownership across service instances on the same database handle", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    const gate = deferred<LinkResult>();
    env.driver.sendFn = () => gate.promise;
    const first = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "同一句" });
    await until(() => env.driver.count("send") === 1);
    // A short-lived sibling service in the same process must not mistake a live dispatch for a crash.
    const sibling = makeService(env.db);
    sibling.registerDriver(env.driver);
    expect(sibling.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    const duplicate = await sibling.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "同一句" });
    expect(duplicate).toMatchObject({ status: "uncertain", reason: "IN_FLIGHT" });
    const competing = await sibling.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "另一句" });
    expect(competing).toMatchObject({ status: "rejected", reason: "BUSY" });
    gate.resolve({ status: "completed", reply: "done", eventId: "ev-done" });
    const result = await first;
    expect(result).toMatchObject({ status: "completed", reply: "done" });
    const replay = await sibling.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "同一句" });
    expect(replay).toMatchObject({ status: "completed", reply: "done" });
    expect(env.driver.count("send")).toBe(1);
  });
});

describe("deleted target replacement", () => {
  it("recreates once on the next send after explicit deletion, keeping inspectable old/new mappings and separate context", async () => {
    const env = createEnv();
    seedTarget(env.driver, "nat-1", "旧会话");
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "u1" });
    expect(r1.status).toBe("completed");
    env.driver.targets.delete("nat-1");

    const checked = await env.service.verifyBinding("sess-1");
    expect(checked).toEqual({ status: "deleted" });
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "deleted", nativeId: "nat-1", generation: 1, tier: "sidebar", mode: "self",
    });
    expect(env.driver.count("create")).toBe(0);
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 1, status: "deleted", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);

    env.driver.counter = 1; // next default create becomes nat-2
    const r2 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "u2" });
    expect(r2).toMatchObject({ status: "completed", generation: 2 });
    expect(r2.target).toMatchObject({ nativeId: "nat-2" });
    expect(env.driver.count("create")).toBe(1);
    const createCall = env.driver.callsOf<{ title: string; requestId: string }>("create")[0]!;
    expect(createCall).toMatchObject({
      title: "旧会话", requestId: "agent-link-create:sess-1:1:2",
    });
    expect((createCall as { model?: string }).model).toBeUndefined();
    const sendCall = env.driver.callsOf<{ text: string; history: LinkTurn[]; target: LinkTarget }>("send")[1]!;
    expect(sendCall.target.nativeId).toBe("nat-2");
    expect(sendCall.text).toBe("u2");
    expect(sendCall.history).toEqual([
      { role: "user", text: "u1", eventId: "r1#user" },
      { role: "assistant", text: "reply:u1", eventId: "evt-1" },
    ]);
    expect(sendCall.history.some((turn) => turn.text === "u2")).toBe(false);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      nativeId: "nat-2", generation: 2, status: "ready", tier: "sidebar", mode: "self",
    });
    expect(env.service.listTargets("sess-1").map((row) => [row.generation, row.target.nativeId, row.status])).toEqual([
      [1, "nat-1", "deleted"],
      [2, "nat-2", "active"],
    ]);
    const again = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "u2" });
    expect(again).toMatchObject({ status: "completed", reply: "reply:u2" });
    expect(env.driver.count("create")).toBe(1);
    expect(env.driver.count("send")).toBe(2);
    // Explicit inspect during a send turn also replaces the target once, with no prior verify.
    env.driver.targets.delete("nat-2");
    env.driver.counter = 2;
    const r3 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "u3" });
    expect(r3).toMatchObject({ status: "completed", generation: 3, target: { nativeId: "nat-3" } });
    expect(env.driver.count("create")).toBe(2);
    expect(env.service.listTargets("sess-1").map((row) => [row.generation, row.target.nativeId, row.status])).toEqual([
      [1, "nat-1", "deleted"],
      [2, "nat-2", "deleted"],
      [3, "nat-3", "active"],
    ]);

    // A failed replacement creation is uncertain, sends nothing, and the same requestId never retries.
    const env2 = createEnv();
    seedTarget(env2.driver, "nat-1", "旧会话");
    await env2.service.bindExisting(bindInput());
    env2.driver.targets.delete("nat-1");
    env2.driver.createFn = () => { throw new Error("create timeout"); };
    const failed = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r-fail", text: "不重投" });
    expect(failed).toMatchObject({ status: "uncertain", reason: "CREATE_UNKNOWN" });
    expect(env2.driver.count("create")).toBe(1);
    expect(env2.driver.count("send")).toBe(0);
    expect(env2.service.getBinding("sess-1")).toMatchObject({
      status: "unknown", nativeId: "nat-1", generation: 1, createUnknown: true,
    });
    const failedRetry = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r-fail", text: "不重投" });
    expect(failedRetry).toMatchObject({ status: "uncertain", reason: "CREATE_UNKNOWN" });
    expect(env2.driver.count("create")).toBe(1);
    expect(env2.driver.count("send")).toBe(0);
    const inspectCallsBefore = env2.driver.count("inspect");
    const anotherRequest = await env2.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-other-after-unknown", text: "换请求也不能盲目再建",
    });
    expect(anotherRequest).toMatchObject({ status: "rejected", reason: "CREATE_UNKNOWN_PENDING" });
    expect(await env2.service.verifyBinding("sess-1")).toMatchObject({
      status: "unknown", reason: "CREATE_UNKNOWN_PENDING",
    });
    expect(env2.driver.count("create")).toBe(1);
    expect(env2.driver.count("send")).toBe(0);
    expect(env2.driver.count("inspect")).toBe(inspectCallsBefore);
    // Only an explicit new binding lifecycle (unbind -> bind) resets the unknown-create guard.
    expect(env2.service.unbind("sess-1", 1)).toBe(true);
    const freshPending = env2.service.bindForNextTurn(pendingInput({ sessionUid: "sess-1", expectedGeneration: 2 }));
    expect(freshPending).toMatchObject({ status: "pending", generation: 3, createUnknown: false, nativeId: null });
    env2.driver.createFn = undefined;
    const freshSend = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r-fresh", text: "重新开始" });
    expect(freshSend).toMatchObject({ status: "completed", generation: 4 });
    expect(env2.driver.count("create")).toBe(2);
  });

  it("retains the binding with explicit status for every non-ready inspect outcome", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    for (const status of ["archived", "busy", "auth", "offline", "unknown", "unsupported"] as const) {
      env.driver.inspectFn = () => ({ status });
      const receipt = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: `r-${status}`, text: "x",
      });
      expect(receipt).toMatchObject({ status: "rejected", reason: `TARGET_${status.toUpperCase()}` });
      expect(env.service.getBinding("sess-1")).toMatchObject({
        status, nativeId: "nat-1", generation: 1, tier: "sidebar", mode: "self",
      });
      expect(env.driver.count("send")).toBe(0);
      expect(env.driver.count("create")).toBe(0);
    }
    env.driver.inspectFn = () => ({ status: "ready", target: target("nat-1", { ...SCOPE, profileId: "acct-2" }) });
    const mismatch = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-mm", text: "x" });
    expect(mismatch).toMatchObject({ status: "rejected", reason: "TARGET_MISMATCH" });
    expect(env.service.getBinding("sess-1")?.status).toBe("mismatch");
    env.driver.inspectFn = () => { throw new Error("inspect failed"); };
    const unknown = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-throw", text: "x" });
    expect(unknown).toMatchObject({ status: "rejected", reason: "TARGET_UNKNOWN" });
    expect(env.service.getBinding("sess-1")?.status).toBe("unknown");
    expect(env.driver.count("send")).toBe(0);
    expect(env.driver.count("create")).toBe(0);

    env.driver.inspectFn = undefined;
    expect(await env.service.verifyBinding("sess-1")).toMatchObject({ status: "ready" });
    const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-ok", text: "恢复" });
    expect(ok.status).toBe("completed");
    expect(env.service.getBinding("sess-1")).toMatchObject({ tier: "sidebar", mode: "self", generation: 1 });
  });
});

describe("generations, expected-version checks and stale pages", () => {
  it("advances the public generation monotonically across bind, create, unbind, clear, rebind, recovery and revocation", async () => {
    const env = createEnv();
    seedTarget(env.driver, "nat-1");
    const first = await env.service.bindExisting(bindInput({ expectedGeneration: 0 }));
    expect(first.generation).toBe(1);
    expect(env.service.unbind("sess-1", 1)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "unbound", generation: 2, nativeId: null });
    // ABA: rebinding the same target locator must not reuse the old generation.
    env.driver.targets.set("nat-1", target("nat-1"));
    const rebound = await env.service.bindExisting(bindInput({ expectedGeneration: 2 }));
    expect(rebound).toMatchObject({ generation: 3, nativeId: "nat-1", status: "ready" });
    const actionsBefore = env.driver.calls.length;
    const staleSend = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-stale", text: "旧页面", expectedGeneration: 1,
    });
    expect(staleSend).toMatchObject({ status: "rejected", reason: "STALE_BINDING", generation: 3 });
    expect(env.driver.calls.length).toBe(actionsBefore);
    expect(env.db.prepare("SELECT 1 FROM sf_agent_link_requests WHERE request_id='r-stale'").get()).toBeUndefined();
    expect(() => env.service.clear("sess-1", 1)).toThrow(AgentLinkError);
    expect(() => env.service.unbind("sess-1", 1)).toThrow(AgentLinkError);
    expect(await env.service.verifyBinding("sess-1", 1)).toMatchObject({ status: "rejected", reason: "STALE_BINDING" });
    expect(await env.service.observe("sess-1", 1)).toMatchObject({ status: "rejected", reason: "STALE_BINDING" });
    await expect(env.service.bindExisting(bindInput({ expectedGeneration: 1, nativeId: "nat-1" })))
      .rejects.toMatchObject({ code: "STALE_BINDING" });
    expect(env.driver.calls.length).toBe(actionsBefore);
    expect(env.service.getBinding("sess-1")).toMatchObject({ generation: 3, status: "ready", nativeId: "nat-1" });
    const fresh = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-fresh", text: "新页面", expectedGeneration: 3,
    });
    expect(fresh).toMatchObject({ status: "completed", generation: 3 });
    // Clearing retained context advances the version but keeps the target binding configured.
    expect(env.service.clear("sess-1", 3)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 4, nativeId: "nat-1", keepContext: false,
    });

    // Pending -> first create -> unbind -> pending -> first create gives 5 distinct generations.
    env.service.bindForNextTurn(pendingInput({ sessionUid: "sess-2", title: "甲", expectedGeneration: 0 }));
    const p1 = await env.service.sendTurn({ sessionUid: "sess-2", requestId: "p1", text: "一" });
    expect(p1.generation).toBe(2);
    expect(env.service.unbind("sess-2", 2)).toBe(true);
    const pendingAgain = env.service.bindForNextTurn(pendingInput({
      sessionUid: "sess-2", title: "甲", expectedGeneration: 3,
    }));
    expect(pendingAgain.generation).toBe(4);
    const p2 = await env.service.sendTurn({ sessionUid: "sess-2", requestId: "p2", text: "二" });
    expect(p2.generation).toBe(5);
    const generations = env.db.prepare(
      "SELECT generation FROM sf_agent_link_requests WHERE session_uid='sess-2' ORDER BY created_at, request_id",
    ).all().map((row) => Number(row.generation));
    expect(generations).toEqual([2, 5]);
    expect(env.service.revoke("sess-1", 4)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "revoked", generation: 5 });
  });

  it("rejects stale pages concurrently and leaves exactly one winner in a bind race", async () => {
    const env = createEnv();
    seedTarget(env.driver, "nat-1");
    seedTarget(env.driver, "nat-2");
    const results = await Promise.allSettled([
      env.service.bindExisting(bindInput({ nativeId: "nat-1", expectedGeneration: 0 })),
      env.service.bindExisting(bindInput({ nativeId: "nat-2", expectedGeneration: 0 })),
    ]);
    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "ALREADY_BOUND" });
    const binding = env.service.getBinding("sess-1")!;
    expect(binding.generation).toBe(1);
    expect(env.service.listTargets("sess-1")).toHaveLength(1);
    expect(env.service.listTargets("sess-1")[0]!.target.nativeId).toBe(binding.nativeId);
    const winner = (fulfilled[0] as PromiseFulfilledResult<any>).value;
    expect(winner.nativeId).toBe(binding.nativeId);
  });

  it("fences stale in-flight receipts across clear while the target stays bound (no local fallback)", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "旧对话" });
    const gate = deferred<LinkResult>();
    env.driver.sendFn = () => gate.promise;
    const inflight = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "飞行中" });
    await until(() => env.driver.count("send") === 2);
    expect(env.service.clear("sess-1", 1)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 2, nativeId: "nat-1", keepContext: false, createUnknown: false,
    });
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 1, status: "active", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    gate.resolve({ status: "completed", reply: "stale-secret", eventId: "ev-stale" });
    const late = await inflight;
    expect(late.status).toBe("uncertain");
    expect(late.reason).toBe("CLEARED");
    expect(late.reply).toBeUndefined();
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("stale-secret");
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    env.driver.sendFn = undefined;
    const fresh = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "新开始" });
    expect(fresh.status).toBe("completed");
    expect(fresh.reply).toBe("reply:新开始");
    expect(env.driver.count("send")).toBe(3);
    const freshSend = env.driver.callsOf<{ history: LinkTurn[]; target: LinkTarget }>("send").at(-1)!;
    expect(freshSend.history).toEqual([]);
    expect(freshSend.target.nativeId).toBe("nat-1");
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:新开始");
    expect(rawText(env.db, "sf_agent_link_turns", "text")).not.toContain("飞行中");
  });
});

describe("authorization and revocation", () => {
  it("re-checks authorization before every external call and revokes/clears when it expires", async () => {
    const actions: string[] = [];
    let allow = true;
    const env = createEnv({
      authorize: (ctx) => { actions.push(ctx.action); return allow; },
    }, caps({ tiers: { sidebar: "available", background: "available" } }));
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    expect(actions).toEqual(["inspect"]);
    await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "一" });
    // Each send re-authorizes "send" at the commit fence (no await) in addition to the
    // pre-dispatch check and the post-send reconciliation.
    expect(actions).toEqual(["inspect", "inspect", "send", "send", "send"]);
    await env.service.verifyBinding("sess-1");
    expect(actions).toEqual(["inspect", "inspect", "send", "send", "send", "inspect"]);
    await env.service.observe("sess-1");
    expect(actions).toEqual(["inspect", "inspect", "send", "send", "send", "inspect", "observe", "observe"]);
    env.driver.targets.delete("nat-1");
    env.driver.counter = 1;
    const r2 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "二" });
    expect(r2.status).toBe("completed");
    expect(actions).toEqual([
      "inspect", "inspect", "send", "send", "send", "inspect", "observe", "observe",
      "inspect", "create", "create", "send", "send", "send",
    ]);
    expect(env.service.getBinding("sess-1")?.generation).toBe(2);
    const callsBefore = env.driver.calls.length;
    allow = false;
    const denied = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "三" });
    expect(denied.status).toBe("rejected");
    expect(denied.reason).toBe("REVOKED");
    expect(env.driver.calls.length).toBe(callsBefore);
    const revoked = env.service.getBinding("sess-1")!;
    expect(revoked).toMatchObject({ status: "revoked", generation: 3, nativeId: null });
    expect(revoked.revokedAt).toBeTruthy();
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets").get()?.n).toBe(0);
    const replay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "一" });
    expect(replay).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(replay.reply).toBeUndefined();
    const newSend = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r4", text: "四" });
    expect(newSend).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(await env.service.verifyBinding("sess-1")).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "rejected", reason: "REVOKED" });
    allow = true;
    const stillRevoked = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r5", text: "五" });
    expect(stillRevoked).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(env.driver.calls.length).toBe(callsBefore);
  });

  it("stops mid-turn before send when authorization expires after inspect, wiping retained content", async () => {
    let allowSend = true;
    const env = createEnv({
      authorize: (ctx) => ctx.action === "send" ? allowSend : true,
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    allowSend = false;
    const denied = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "机密" });
    expect(denied).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(env.driver.count("inspect")).toBe(2);
    expect(env.driver.count("send")).toBe(0);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "revoked", nativeId: null });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("机密");
  });
});

describe("clear, unbind, revoke and privacy", () => {
  it("clear only forgets retained context and stops retention while keeping the bound target", async () => {
    const env = createEnv();
    seedTarget(env.driver, "nat-1", "原会话");
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "机密原文" });
    expect(r1).toMatchObject({ status: "completed", reply: "reply:机密原文" });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).toContain("reply:机密原文");

    expect(env.service.clear("sess-1", 1)).toBe(true);
    const cleared = env.service.getBinding("sess-1")!;
    expect(cleared).toMatchObject({
      status: "ready", generation: 2, nativeId: "nat-1", title: "原会话", tier: "sidebar", mode: "self",
      keepContext: false, createUnknown: false,
    });
    expect(cleared.revokedAt).toBeNull();
    expect(cleared.clearedAt).toBeNull();
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 1, status: "active", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("机密原文");
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:");
    expect(() => env.service.clear("sess-1", 1)).toThrow(AgentLinkError);
    const sendsBefore = env.driver.count("send");
    const oldReplay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "机密原文" });
    expect(oldReplay).toMatchObject({ status: "completed", reason: "CLEARED" });
    expect(oldReplay.reply).toBeUndefined();
    expect(env.driver.count("send")).toBe(sendsBefore);

    // The clear keeps the target configured; the next turn goes to that external target, not local.
    const newSend = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "新消息" });
    expect(newSend).toMatchObject({ status: "completed", reply: "reply:新消息", generation: 2 });
    expect(env.driver.count("send")).toBe(sendsBefore + 1);
    const newCall = env.driver.callsOf<{ target: LinkTarget; history: LinkTurn[] }>("send").at(-1)!;
    expect(newCall.target.nativeId).toBe("nat-1");
    expect(newCall.history).toEqual([]);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:新消息");

    const third = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "再一条" });
    expect(third.status).toBe("completed");
    expect(env.driver.count("send")).toBe(sendsBefore + 2);
    expect(env.driver.callsOf<{ target: LinkTarget }>("send").at(-1)!.target.nativeId).toBe("nat-1");

    // Only unbind returns the host conversation to local (no bound target).
    expect(env.service.unbind("sess-1", 2)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "unbound", generation: 3, nativeId: null,
    });
    expect(env.service.listTargets("sess-1")).toEqual([]);
    const callsBeforeLocal = env.driver.calls.length;
    const afterUnbind = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r4", text: "回本体" });
    expect(afterUnbind).toMatchObject({ status: "rejected", reason: "UNBOUND" });
    expect(env.driver.calls.length).toBe(callsBeforeLocal);
  });

  it("unbind and revoke purge content, advance generation and leave called drivers alone", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "解绑前" });
    expect(r1.status).toBe("completed");
    expect(env.service.unbind("sess-1", 1)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "unbound", generation: 2, nativeId: null });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets").get()?.n).toBe(0);
    expect(env.service.unbind("sess-1")).toBe(false);
    const replay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "解绑前" });
    expect(replay).toMatchObject({ status: "rejected", reason: "UNBOUND" });
    expect(replay.reply).toBeUndefined();
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:");

    const env2 = createEnv();
    seedTarget(env2.driver);
    await env2.service.bindExisting(bindInput({ keepContext: true }));
    await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "撤权前" });
    expect(env2.service.revoke("sess-1", 1)).toBe(true);
    expect(env2.service.getBinding("sess-1")).toMatchObject({ status: "revoked", generation: 2, nativeId: null });
    expect(env2.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env2.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:");
    const revokedReplay = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "撤权前" });
    expect(revokedReplay).toMatchObject({ status: "rejected", reason: "REVOKED" });
    expect(revokedReplay.reply).toBeUndefined();
  });
});

describe("read-only observation", () => {
  it("observes without mutating bindings, turns or request ledgers and validates every turn", async () => {
    let allowObserve = true;
    const actions: string[] = [];
    const env = createEnv({
      authorize: (ctx) => { actions.push(ctx.action); return allowObserve; },
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "原对话" });
    env.driver.observeFn = () => ([
      { role: "user", text: "观察一", eventId: "o1", ...({ extra: "ignored" } as any) },
      { role: "assistant", text: "观察二", eventId: "o2" },
    ]);
    const bindingSnapshot = JSON.stringify(env.service.getBinding("sess-1"));
    const rawTurnsBefore = env.db.prepare("SELECT * FROM sf_agent_link_turns ORDER BY seq").all();
    const rawRequestsBefore = env.db.prepare("SELECT * FROM sf_agent_link_requests ORDER BY request_id").all();
    const observed = await env.service.observe("sess-1", 1);
    expect(observed).toEqual({
      status: "ok",
      turns: [
        { role: "user", text: "观察一", eventId: "o1" },
        { role: "assistant", text: "观察二", eventId: "o2" },
      ],
    });
    expect(actions.at(-1)).toBe("observe");
    expect(JSON.stringify(env.service.getBinding("sess-1"))).toBe(bindingSnapshot);
    expect(env.db.prepare("SELECT * FROM sf_agent_link_turns ORDER BY seq").all()).toEqual(rawTurnsBefore);
    expect(env.db.prepare("SELECT * FROM sf_agent_link_requests ORDER BY request_id").all()).toEqual(rawRequestsBefore);

    const observeCalls = env.driver.count("observe");
    env.driver.observeFn = () => [{ role: "tool", text: "x", eventId: "e" } as any];
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "rejected", reason: "INVALID_OBSERVATION" });
    env.driver.observeFn = () => [{ role: "user", text: "x", eventId: "" }];
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "rejected", reason: "INVALID_OBSERVATION" });
    expect(env.db.prepare("SELECT * FROM sf_agent_link_turns ORDER BY seq").all()).toEqual(rawTurnsBefore);

    env.driver.capabilities = caps({ observe: false });
    const observeBefore = env.driver.count("observe");
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "unsupported", reason: "OBSERVE_UNSUPPORTED" });
    expect(env.driver.count("observe")).toBe(observeBefore);
    env.driver.capabilities = caps();
    allowObserve = false;
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "unauthorized", reason: "UNAUTHORIZED" });
    expect(env.db.prepare("SELECT * FROM sf_agent_link_turns ORDER BY seq").all()).toEqual(rawTurnsBefore);
    expect(JSON.stringify(env.service.getBinding("sess-1"))).toBe(bindingSnapshot);
    expect(observeCalls).toBeGreaterThan(0);
    env.service.unbind("sess-1");
    expect(await env.service.observe("sess-1")).toMatchObject({ status: "rejected", reason: "UNBOUND" });
  });

  it("re-checks observe authorization after the read and drops plaintext when it expires", async () => {
    let authAllowed = true;
    const env = createEnv({
      authorize: (ctx) => ctx.action === "observe" ? authAllowed : true,
    });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const bindingBefore = JSON.stringify(env.service.getBinding("sess-1"));
    const gate = deferred<LinkTurn[]>();
    let entered = false;
    env.driver.observeFn = () => { entered = true; return gate.promise; };
    const pending = env.service.observe("sess-1", 1);
    await until(() => entered);
    authAllowed = false;
    gate.resolve([
      { role: "user", text: "目标私密原文-绝密", eventId: "u1" },
      { role: "assistant", text: "目标私密回复-绝密", eventId: "a1" },
    ]);
    const denied = await pending;
    expect(denied.status).not.toBe("ok");
    expect(denied).toEqual({ status: "unauthorized", reason: "UNAUTHORIZED" });
    expect(denied.turns ?? []).toEqual([]);
    expect(JSON.stringify(denied)).not.toContain("绝密");
    expect(JSON.stringify(env.service.getBinding("sess-1"))).toBe(bindingBefore);

    authAllowed = true;
    env.driver.observeFn = async () => ([
      { role: "user", text: "观察一", eventId: "o1" },
      { role: "assistant", text: "观察二", eventId: "o2" },
    ]);
    const allowed = await env.service.observe("sess-1", 1);
    expect(allowed).toEqual({
      status: "ok",
      turns: [
        { role: "user", text: "观察一", eventId: "o1" },
        { role: "assistant", text: "观察二", eventId: "o2" },
      ],
    });
  });
});

describe("accepted vs completed, model facts and driver trust", () => {
  it("distinguishes accepted from completed and only stores the assistant reply when completed", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    env.driver.sendFn = () => ({ status: "accepted", reply: "should-not-leak", eventId: "ev-acc", reason: "queued" });
    const accepted = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "排队" });
    expect(accepted).toMatchObject({ status: "accepted", eventId: "ev-acc", reason: "queued" });
    expect(accepted.reply).toBeUndefined();
    let turns = env.db.prepare("SELECT role, text, event_id AS eventId FROM sf_agent_link_turns ORDER BY seq").all();
    expect(turns).toEqual([{ role: "user", text: "排队", eventId: "r1#user" }]);
    const replay = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "排队" });
    expect(replay).toMatchObject({ status: "accepted", eventId: "ev-acc" });
    expect(replay.reply).toBeUndefined();

    env.driver.sendFn = () => ({ status: "completed", reply: "真正回复", eventId: "ev-done" });
    const completed = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "完成" });
    expect(completed).toMatchObject({ status: "completed", reply: "真正回复", eventId: "ev-done" });
    const second = env.driver.callsOf<{ history: LinkTurn[] }>("send")[1]!;
    expect(second.history).toEqual([]);
    turns = env.db.prepare("SELECT role, text, event_id AS eventId FROM sf_agent_link_turns ORDER BY seq").all();
    expect(turns).toEqual([
      { role: "user", text: "排队", eventId: "r1#user" },
      { role: "user", text: "完成", eventId: "r2#user" },
      { role: "assistant", text: "真正回复", eventId: "ev-done" },
    ]);
  });

  it("keeps binding state honest when the driver rejects a send", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const cases = [
      { reason: "target-busy", expected: "busy" },
      { reason: "TARGET_ARCHIVED", expected: "archived" },
      { reason: "permission-denied", expected: "auth" },
      { reason: "target-offline", expected: "offline" },
      { reason: "TARGET_SAID_NO", expected: "unknown" },
    ] as const;
    for (const [index, item] of cases.entries()) {
      env.driver.sendFn = () => ({ status: "rejected", reason: item.reason });
      const rejected = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: `r-reject-${index}`, text: "正文",
      });
      expect(rejected).toMatchObject({ status: "rejected", reason: item.reason });
      expect(rejected.status).not.toBe("uncertain");
      const binding = env.service.getBinding("sess-1");
      expect(binding).toMatchObject({
        nativeId: "nat-1", generation: 1, status: item.expected, lastCheckStatus: item.expected,
      });
      expect(binding?.status).not.toBe("ready");
      expect(binding?.lastCheckStatus).not.toBe("ready");
    }
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 1, status: "active", target: expect.objectContaining({ nativeId: "nat-1" }) }),
    ]);
    env.driver.sendFn = undefined;
    const recovered = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-reject-recovered", text: "恢复",
    });
    expect(recovered).toMatchObject({ status: "completed", reply: "reply:恢复" });
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "ready", lastCheckStatus: "ready" });
  });

  it("enforces the target model capability without changing the selection", async () => {
    const env = createEnv({}, caps({ models: ["m1", "m2"] }));
    seedTarget(env.driver);
    await expect(env.service.bindExisting(bindInput({ model: "m3" }))).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE" });
    const bound = await env.service.bindExisting(bindInput({ model: "m1" }));
    expect(bound.model).toBe("m1");
    const ok = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "一" });
    expect(ok.status).toBe("completed");
    expect(env.driver.callsOf<{ model?: string }>("send")[0]!.model).toBe("m1");
    env.driver.capabilities = caps({ models: ["m2"] });
    const callsBefore = env.driver.calls.length;
    const blocked = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "二" });
    expect(blocked).toMatchObject({ status: "rejected", reason: "MODEL_UNAVAILABLE" });
    expect(env.driver.calls.length).toBe(callsBefore);
    expect(env.service.getBinding("sess-1")).toMatchObject({ model: "m1", tier: "sidebar", generation: 1 });
    env.driver.capabilities = caps({ models: ["m1", "m2"] });
    const retried = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r3", text: "三" });
    expect(retried.status).toBe("completed");
  });

  it("accepts only validated trusted drivers with exact scope and rejects malformed inputs", async () => {
    const env = createEnv();
    const invalidScope = { scope: { app: "dsh", deviceId: "", profileId: "p", workspace: "w" }, capabilities: caps() } as any;
    expect(() => env.service.registerDriver(invalidScope)).toThrow(AgentLinkError);
    const missingSend = { scope: { ...SCOPE, deviceId: "dev-B" }, capabilities: caps() } as any;
    expect(() => env.service.registerDriver(missingSend)).toThrow(AgentLinkError);
    const duplicate = new FakeDriver(SCOPE, caps());
    let conflict: unknown;
    try { env.service.registerDriver(duplicate); } catch (error) { conflict = error; }
    expect(conflict).toMatchObject({ code: "DRIVER_CONFLICT" });
    env.service.registerDriver(env.driver); // same instance is idempotent
    expect(env.service.unregisterDriver(SCOPE)).toBe(true);
    expect(env.service.unregisterDriver(SCOPE)).toBe(false);

    const missing = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-none", text: "x" });
    expect(missing).toMatchObject({ status: "rejected", reason: "NOT_BOUND" });
    for (const bad of [
      { sessionUid: "sess-1", requestId: "r", text: "" },
      { sessionUid: "sess-1", requestId: "r", text: 7 },
      { sessionUid: "", requestId: "r", text: "x" },
      { sessionUid: "sess-1", requestId: "", text: "x" },
      { sessionUid: "sess-1", requestId: "r", text: "x", notes: "not-array" },
      { sessionUid: "sess-1", requestId: "r", text: "x", notes: [1] },
      { sessionUid: "sess-1", requestId: "r", text: "x", signal: { aborted: "no" } },
    ]) {
      await expect(env.service.sendTurn(bad as any)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    const emptyDb = openSqlite(join(dir, "unmigrated.sqlite"));
    openDbs.push(emptyDb);
    const unmigrated = makeService(emptyDb);
    expect(() => unmigrated.getBinding("sess-1")).toThrow(expect.objectContaining({ code: "NOT_MIGRATED" }));
    await expect(unmigrated.sendTurn({ sessionUid: "sess-1", requestId: "r", text: "x" }))
      .rejects.toMatchObject({ code: "NOT_MIGRATED" });
  });
});

describe("cancellation, in-flight revocation and unknown creation", () => {
  it("aborts unstarted work during async preparation but reconciles submitted create and send", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput());
    const preAborted = new AbortController();
    preAborted.abort();
    const callsBefore = env.driver.calls.length;
    const early = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-early", text: "未开始", signal: preAborted.signal,
    });
    expect(early).toMatchObject({ status: "rejected", reason: "ABORTED" });
    expect(env.driver.calls.length).toBe(callsBefore);
    expect(env.db.prepare("SELECT 1 FROM sf_agent_link_requests WHERE request_id='r-early'").get()).toBeUndefined();

    // Abort while the create authorization is still pending: no create/send may start.
    let releaseCreateAuth: ((value: boolean) => void) | undefined;
    const env2 = createEnv({
      authorize: (ctx) => {
        if (ctx.action === "create" && ctx.requestId === "r-abort") {
          return new Promise<boolean>((resolve) => { releaseCreateAuth = resolve; });
        }
        return true;
      },
    });
    env2.service.bindForNextTurn(pendingInput({ title: "取消测试" }));
    const controller = new AbortController();
    const pendingTurn = env2.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-abort", text: "取消", signal: controller.signal,
    });
    await until(() => releaseCreateAuth !== undefined);
    controller.abort();
    releaseCreateAuth!(true);
    const aborted = await pendingTurn;
    expect(aborted).toMatchObject({ status: "rejected", reason: "ABORTED" });
    expect(env2.driver.count("create")).toBe(0);
    expect(env2.driver.count("send")).toBe(0);
    expect(env2.service.getBinding("sess-1")).toMatchObject({
      status: "pending", nativeId: null, generation: 1, createUnknown: false,
    });
    const afterAbort = await env2.service.sendTurn({ sessionUid: "sess-1", requestId: "r-ok", text: "继续" });
    expect(afterAbort).toMatchObject({ status: "completed", generation: 2 });
    expect(env2.driver.count("create")).toBe(1);

    // Abort while inspect is pending: discard the read result and send nothing.
    const inspectGate = deferred<LinkCheck>();
    const env3 = createEnv();
    seedTarget(env3.driver);
    await env3.service.bindExisting(bindInput());
    env3.driver.inspectFn = () => inspectGate.promise;
    const inspectController = new AbortController();
    const inspectTurn = env3.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-inspect-abort", text: "检查中取消", signal: inspectController.signal,
    });
    await until(() => env3.driver.count("inspect") === 2);
    inspectController.abort();
    inspectGate.resolve({ status: "ready", target: target("nat-1") });
    const inspectAborted = await inspectTurn;
    expect(inspectAborted).toMatchObject({ status: "rejected", reason: "ABORTED" });
    expect(env3.driver.count("send")).toBe(0);
    expect(env3.service.getBinding("sess-1")).toMatchObject({
      status: "ready", nativeId: "nat-1", generation: 1,
    });
    env3.driver.inspectFn = undefined;
    expect((await env3.service.sendTurn({ sessionUid: "sess-1", requestId: "r-next", text: "继续" })).status)
      .toBe("completed");

    // Abort after create was submitted: reconcile the created target mapping, skip send.
    const createGate = deferred<LinkTarget>();
    let createEntered = false;
    const env4 = createEnv();
    env4.service.bindForNextTurn(pendingInput({ title: "取消创建" }));
    env4.driver.createFn = () => { createEntered = true; return createGate.promise; };
    const createController = new AbortController();
    const createTurn = env4.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-create-sub", text: "创建已提交", signal: createController.signal,
    });
    await until(() => createEntered);
    createController.abort();
    createGate.resolve(target("nat-9", SCOPE, "取消创建"));
    const createAborted = await createTurn;
    expect(createAborted).toMatchObject({
      status: "rejected", reason: "ABORTED", generation: 2, target: { nativeId: "nat-9" },
    });
    expect(env4.driver.count("create")).toBe(1);
    expect(env4.driver.count("send")).toBe(0);
    expect(env4.service.getBinding("sess-1")).toMatchObject({
      status: "ready", nativeId: "nat-9", generation: 2, createUnknown: false,
    });
    expect(env4.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 2, status: "active", target: expect.objectContaining({ nativeId: "nat-9" }) }),
    ]);
    env4.driver.targets.set("nat-9", target("nat-9", SCOPE, "取消创建"));
    env4.driver.createFn = undefined;
    const afterCreate = await env4.service.sendTurn({ sessionUid: "sess-1", requestId: "r-after-create", text: "继续" });
    expect(afterCreate).toMatchObject({ status: "completed", generation: 2 });
    expect(env4.driver.count("create")).toBe(1);
    expect(env4.driver.count("send")).toBe(1);
    expect(env4.driver.callsOf<{ history: LinkTurn[] }>("send")[0]!.history).toEqual([]);

    // Abort after send was submitted: the real outcome is still reconciled and stored.
    const sendGate = deferred<LinkResult>();
    let sendEntered = false;
    const env5 = createEnv();
    seedTarget(env5.driver);
    await env5.service.bindExisting(bindInput({ keepContext: true }));
    env5.driver.sendFn = () => { sendEntered = true; return sendGate.promise; };
    const sendController = new AbortController();
    const sendTurn = env5.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-send-sub", text: "发送已提交", signal: sendController.signal,
    });
    await until(() => sendEntered);
    sendController.abort();
    sendGate.resolve({ status: "completed", reply: "仍要对账", eventId: "ev-done" });
    const sendDone = await sendTurn;
    expect(sendDone).toMatchObject({ status: "completed", reply: "仍要对账", eventId: "ev-done" });
    expect(env5.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);
    expect(rawText(env5.db, "sf_agent_link_requests", "result_json")).toContain("仍要对账");

    // Abort while bindExisting inspects: no binding row is written.
    const bindGate = deferred<LinkCheck>();
    const env6 = createEnv();
    const bindTarget = target("nat-bind");
    env6.driver.targets.set("nat-bind", bindTarget);
    env6.driver.inspectFn = () => bindGate.promise;
    const bindController = new AbortController();
    const bindingTurn = env6.service.bindExisting({
      ...bindInput({ sessionUid: "sess-bind", nativeId: "nat-bind" }),
      signal: bindController.signal,
    });
    await until(() => env6.driver.count("inspect") === 1);
    bindController.abort();
    bindGate.resolve({ status: "ready", target: bindTarget });
    await expect(bindingTurn).rejects.toMatchObject({ code: "ABORTED" });
    expect(env6.service.getBinding("sess-bind")).toBeNull();
    expect(env6.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_bindings").get()?.n).toBe(0);
  });

  it("unknown create after a crash blocks a different requestId until a new binding lifecycle", async () => {
    const env = createEnv();
    env.service.bindForNextTurn(pendingInput({ title: "未知创建" }));
    const gate = deferred<LinkTarget>();
    let entered = false;
    env.driver.createFn = () => { entered = true; return gate.promise; };
    const original = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-crash-create", text: "创建中崩溃" });
    await until(() => entered);
    const restartedDb = openSqlite(env.path);
    openDbs.push(restartedDb);
    const restarted = makeService(restartedDb);
    restarted.registerDriver(env.driver);
    expect(restarted.getBinding("sess-1")).toMatchObject({
      status: "unknown", generation: 2, nativeId: null, createUnknown: true,
    });
    const retried = await restarted.sendTurn({
      sessionUid: "sess-1", requestId: "r-crash-create", text: "创建中崩溃",
    });
    expect(retried).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    const otherRequest = await restarted.sendTurn({
      sessionUid: "sess-1", requestId: "r-new-create", text: "换请求也不盲目创建",
    });
    expect(otherRequest).toMatchObject({ status: "rejected", reason: "CREATE_UNKNOWN_PENDING" });
    expect(env.driver.count("create")).toBe(1);
    gate.resolve(target("nat-ghost", SCOPE, "未知创建"));
    const late = await original;
    expect(late.status).toBe("uncertain");
    expect(late.reply).toBeUndefined();
    expect(restarted.getBinding("sess-1")).toMatchObject({
      status: "unknown", generation: 2, nativeId: null, createUnknown: true,
    });
    expect(restarted.listTargets("sess-1")).toEqual([]);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
  });

  it("discards a late reply when authorization is revoked while send is in flight", async () => {
    let allow = true;
    const env = createEnv({ authorize: () => allow });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const gate = deferred<LinkResult>();
    let entered = false;
    env.driver.sendFn = () => { entered = true; return gate.promise; };
    const pending = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-revoke-inflight", text: "撤权中" });
    await until(() => entered);
    allow = false;
    gate.resolve({ status: "completed", reply: "revoked-secret", eventId: "ev-leak" });
    const result = await pending;
    expect(result).toMatchObject({ status: "uncertain", reason: "REVOKED" });
    expect(result.reply).toBeUndefined();
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "revoked", generation: 2, nativeId: null,
    });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("revoked-secret");
    const ledger = env.db.prepare(
      "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'r-revoke-inflight'",
    ).get();
    expect(ledger?.status).toBe("uncertain");
    expect(String(ledger?.resultJson)).not.toContain("revoked-secret");
    expect(String(ledger?.resultJson)).not.toContain("撤权中");
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-revoke-inflight", text: "撤权中",
    });
    expect(replay).toMatchObject({ status: "uncertain", reason: "REVOKED" });
    expect(replay.reply).toBeUndefined();
    expect(env.driver.count("send")).toBe(1);
  });

  it("reports an uncertain/REVOKED outcome when send throws after authorization is revoked", async () => {
    let allow = true;
    const env = createEnv({ authorize: () => allow });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const old = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-before-drop", text: "旧轮" });
    expect(old.status).toBe("completed");
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);
    const sendsBefore = env.driver.count("send");
    env.driver.sendFn = () => {
      allow = false;
      throw new Error("transport drop after submit");
    };
    const dropped = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-drop-revoke", text: "提交后撤权",
    });
    expect(dropped).toMatchObject({ status: "uncertain", reason: "REVOKED" });
    expect(dropped.reply).toBeUndefined();
    expect(env.driver.count("send") - sendsBefore).toBe(1);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "revoked", generation: 2, nativeId: null });
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    const ledger = env.db.prepare(
      "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'r-drop-revoke'",
    ).get();
    expect(ledger?.status).toBe("uncertain");
    expect(String(ledger?.resultJson)).not.toContain("提交后撤权");
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("reply:");
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-drop-revoke", text: "提交后撤权",
    });
    expect(replay).toMatchObject({ status: "uncertain", reason: "REVOKED" });
    expect(replay.reply).toBeUndefined();
    expect(env.driver.count("send") - sendsBefore).toBe(1);
  });

  it("leaves a newer binding untouched when a submitted send is revoked after rebinding", async () => {
    let allowSend = true;
    const env = createEnv({ authorize: (ctx) => ctx.action === "send" ? allowSend : true });
    seedTarget(env.driver, "nat-old", "旧目标");
    seedTarget(env.driver, "nat-new", "新目标");
    await env.service.bindExisting(bindInput({ nativeId: "nat-old", keepContext: true }));
    let newBindingSnapshot = "";
    let newTargetsSnapshot = "";
    env.driver.sendFn = async () => {
      expect(env.service.unbind("sess-1", 1)).toBe(true);
      await env.service.bindExisting(bindInput({
        sessionUid: "sess-1", nativeId: "nat-new", expectedGeneration: 2, keepContext: true,
      }));
      newBindingSnapshot = JSON.stringify(env.service.getBinding("sess-1"));
      newTargetsSnapshot = JSON.stringify(env.service.listTargets("sess-1"));
      allowSend = false;
      return { status: "completed", reply: "old-secret", eventId: "ev-old" };
    };
    const result = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-rebound", text: "旧正文",
    });
    expect(result).toMatchObject({ status: "uncertain", reason: "UNBOUND" });
    expect(result.status).not.toBe("rejected");
    expect(result.reply).toBeUndefined();
    expect(JSON.stringify(env.service.getBinding("sess-1"))).toBe(newBindingSnapshot);
    expect(JSON.stringify(env.service.listTargets("sess-1"))).toBe(newTargetsSnapshot);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 3, nativeId: "nat-new", createUnknown: false,
    });
    expect(env.service.listTargets("sess-1")).toEqual([
      expect.objectContaining({ generation: 3, status: "active", target: expect.objectContaining({ nativeId: "nat-new" }) }),
    ]);
    const sendsAfter = env.driver.count("send");
    expect(sendsAfter).toBe(1);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("old-secret");
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-rebound", text: "旧正文",
    });
    expect(replay).toMatchObject({ status: "uncertain", reason: "UNBOUND" });
    expect(replay.reply).toBeUndefined();
    expect(env.driver.count("send")).toBe(sendsAfter);
  });

  it("discards a late reply when the bound link is explicitly revoked while send is in flight", async () => {
    const env = createEnv();
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const gate = deferred<LinkResult>();
    let entered = false;
    env.driver.sendFn = () => { entered = true; return gate.promise; };
    const pending = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-revoke-link", text: "撤权中" });
    await until(() => entered);
    expect(env.service.revoke("sess-1", 1)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "revoked", generation: 2, nativeId: null });
    gate.resolve({ status: "completed", reply: "late-revoked-secret", eventId: "ev-late" });
    const late = await pending;
    expect(late).toMatchObject({ status: "uncertain", reason: "REVOKED" });
    expect(late.reply).toBeUndefined();
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(rawText(env.db, "sf_agent_link_requests", "result_json")).not.toContain("late-revoked-secret");
    expect(env.driver.count("send")).toBe(1);
  });

  it("clear during an in-flight create keeps the binding but blocks blind re-creation", async () => {
    const env = createEnv();
    env.service.bindForNextTurn(pendingInput({ title: "创建中清除" }));
    const gate = deferred<LinkTarget>();
    let entered = false;
    env.driver.createFn = () => { entered = true; return gate.promise; };
    const pending = env.service.sendTurn({ sessionUid: "sess-1", requestId: "r-clear-create", text: "创建中" });
    await until(() => entered);
    expect(env.service.clear("sess-1", 1)).toBe(true);
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "unknown", generation: 2, keepContext: false, createUnknown: true, nativeId: null,
    });
    gate.resolve(target("nat-clear-race", SCOPE, "创建中清除"));
    const late = await pending;
    expect(late).toMatchObject({ status: "uncertain", reason: "CLEARED" });
    expect(late.reply).toBeUndefined();
    expect(env.driver.count("create")).toBe(1);
    const another = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "r-after-clear-create", text: "换请求",
    });
    expect(another).toMatchObject({ status: "rejected", reason: "CREATE_UNKNOWN_PENDING" });
    expect(env.driver.count("create")).toBe(1);
    expect(env.service.listTargets("sess-1")).toEqual([]);
  });

  it("refuses a replacement before create when the history limit leaves nothing to restore", async () => {
    const env = createEnv({ maxContextChars: 0 });
    seedTarget(env.driver);
    await env.service.bindExisting(bindInput({ keepContext: true }));
    const r1 = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r1", text: "aa" });
    expect(r1.status).toBe("completed");
    env.driver.targets.delete("nat-1");
    const callsBefore = env.driver.calls.length;
    const blocked = await env.service.sendTurn({ sessionUid: "sess-1", requestId: "r2", text: "bb" });
    expect(blocked).toMatchObject({ status: "rejected", reason: "CONTEXT_UNSUPPORTED" });
    expect(env.driver.count("create")).toBe(0);
    expect(env.driver.calls.length).toBe(callsBefore + 1); // inspect only
    expect(env.service.getBinding("sess-1")).toMatchObject({
      status: "deleted", nativeId: "nat-1", generation: 1, keepContext: true,
    });
  });
});
