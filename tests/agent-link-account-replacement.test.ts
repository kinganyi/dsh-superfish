/**
 * P3 deletion gate: an app whose official account is unverified never auto-creates a
 * replacement target (or carries retained history) after a trusted deletion report.
 * Codex/dsh keep their existing automatic replacement behavior. Real temporary SQLite +
 * real AgentLinkService + synthetic driver only; no real app, account, or credential.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureMigrations } from "../src/storage/migrator";
import { AgentLinkService } from "../src/app/orchestration/agent-link-service";
import type {
  LinkApp,
  LinkCapabilities,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link";

const FP = "fp-account-phase1";

function caps(): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
    create: true,
    resume: true,
    context: true,
    observe: true,
  };
}

function scopeFor(app: LinkApp): LinkScope {
  return { app, deviceId: "dev-A", profileId: `acct-${app}`, workspace: `/ws/${app}` };
}

class ScriptedDriver implements LinkDriver {
  scope: LinkScope;
  capabilities: LinkCapabilities = caps();
  targets = new Map<string, LinkTarget>();
  createInputs: Array<{ title: string; requestId: string }> = [];
  sendInputs: Array<{ target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[] }> = [];
  observeCalls = 0;
  private created = 0;

  constructor(scope: LinkScope) {
    this.scope = scope;
  }

  seedTarget(nativeId: string, title: string): void {
    this.targets.set(nativeId, { ...this.scope, nativeId, title });
  }

  async list(): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    return { targets: [...this.targets.values()], complete: true };
  }

  async inspect(nativeId: string) {
    const target = this.targets.get(nativeId);
    return target ? { status: "ready" as const, target } : { status: "deleted" as const };
  }

  async create(input: { title: string; requestId: string }): Promise<LinkTarget> {
    this.createInputs.push({ title: input.title, requestId: input.requestId });
    this.created += 1;
    const created: LinkTarget = { ...this.scope, nativeId: `created-${this.created}`, title: input.title };
    this.targets.set(created.nativeId, created);
    return created;
  }

  async send(input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[];
  }): Promise<LinkResult> {
    this.sendInputs.push({
      target: input.target,
      requestId: input.requestId,
      text: input.text,
      history: input.history.map((turn) => ({ ...turn })),
      notes: [...input.notes],
    });
    return { status: "completed", reply: `reply:${input.text}`, eventId: `evt-${this.sendInputs.length}` };
  }

  async observe(): Promise<LinkTurn[]> {
    this.observeCalls += 1;
    return [];
  }
}

interface Env {
  db: SqlDatabase;
  driver: ScriptedDriver;
  service: AgentLinkService;
}

let dir: string;
let seedPath: string;
let serial = 0;
let clock = 0;
const openDbs: SqlDatabase[] = [];

function now(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 29, 5, 30, 0) + clock * 1000).toISOString();
}

async function makeEnv(app: LinkApp): Promise<Env> {
  const scope = scopeFor(app);
  const path = join(dir, `replacement-${++serial}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  const driver = new ScriptedDriver(scope);
  const service = new AgentLinkService(db, { now });
  service.setIdentityReader(() => FP);
  service.registerDriver(driver);
  driver.seedTarget("nat-1", "原会话");
  await service.bindExisting({
    sessionUid: "sess-1",
    ...scope,
    tier: "sidebar",
    mode: "self",
    nativeId: "nat-1",
    keepContext: true,
    identityFingerprint: FP,
  });
  return { db, driver, service };
}

function requestRow(env: Env, requestId: string): { status: string; resultJson: string } | undefined {
  return env.db.prepare(
    "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = ?",
  ).get(requestId) as { status: string; resultJson: string } | undefined;
}

function turnsText(env: Env): string {
  return env.db.prepare("SELECT text AS v FROM sf_agent_link_turns").all()
    .map((row) => String(row.v ?? ""))
    .join("\n");
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-agent-link-account-replacement-"));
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
    try {
      openDbs.pop()!.close();
    } catch {
      /* already closed */
    }
  }
});

afterAll(() => {
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-agent-link-account-replacement-")) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

describe("P3 未核账号删除门", () => {
  it.each(["antigravity", "workbuddy", "zcode"] as const)(
    "%s：删除后记录 deleted 并拒绝 TARGET_DELETED，零 create、零续发历史；人工确认重绑后可继续",
    async (app) => {
      const env = await makeEnv(app);
      const scope = scopeFor(app);
      const first = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r1", text: "第一轮上下文", expectedGeneration: 1,
      });
      expect(first).toMatchObject({ status: "completed", reply: "reply:第一轮上下文" });
      expect(env.driver.sendInputs).toHaveLength(1);

      env.driver.targets.delete("nat-1");
      const denied = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r2", text: "未核不得自动续建", expectedGeneration: 1,
      });
      expect(denied).toMatchObject({ status: "rejected", reason: "TARGET_DELETED", generation: 1 });
      expect(env.driver.createInputs).toHaveLength(0);
      expect(env.driver.sendInputs).toHaveLength(1);
      expect(env.driver.sendInputs[0]!.text).toBe("第一轮上下文");
      expect(env.service.getBinding("sess-1")).toMatchObject({
        app, status: "deleted", nativeId: "nat-1", generation: 1,
      });
      expect(requestRow(env, "r2")).toMatchObject({ status: "rejected" });
      expect(requestRow(env, "r2")!.resultJson).toContain("TARGET_DELETED");
      expect(turnsText(env)).not.toContain("未核不得自动续建");

      const replay = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r2", text: "未核不得自动续建", expectedGeneration: 1,
      });
      expect(replay).toMatchObject({ status: "rejected", reason: "TARGET_DELETED" });
      expect(env.driver.createInputs).toHaveLength(0);
      expect(env.driver.sendInputs).toHaveLength(1);

      // Manual reconfirmation is an explicit unbind/return-to-self followed by a fresh bind.
      expect(env.service.unbind("sess-1", 1)).toBe(true);
      const rebound = await env.service.bindForNextTurn({
        sessionUid: "sess-1",
        ...scope,
        tier: "sidebar",
        mode: "self",
        title: "人工重绑的新目标",
        keepContext: true,
        expectedGeneration: 0,
        identityFingerprint: FP,
      });
      expect(rebound.nativeId).toBeNull();
      expect(rebound.generation).toBeGreaterThan(1);
      const afterRebind = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r3", text: "人工确认后再发", expectedGeneration: rebound.generation,
      });
      expect(afterRebind).toMatchObject({ status: "completed", reply: "reply:人工确认后再发" });
      expect(env.driver.createInputs).toHaveLength(1);
      expect(env.driver.sendInputs).toHaveLength(2);
      expect(env.service.getBinding("sess-1")).toMatchObject({ status: "ready" });
      expect(env.service.getBinding("sess-1")?.nativeId).not.toBe("nat-1");
    },
  );

  it.each(["dsh", "codex"] as const)(
    "%s：既有已确认删除后自动替代、携带历史的行为保持",
    async (app) => {
      const env = await makeEnv(app);
      const first = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r1", text: "可续接上下文", expectedGeneration: 1,
      });
      expect(first).toMatchObject({ status: "completed", reply: "reply:可续接上下文" });

      env.driver.targets.delete("nat-1");
      const replaced = await env.service.sendTurn({
        sessionUid: "sess-1", requestId: "r2", text: "自动替代后的输入", expectedGeneration: 1,
      });
      expect(replaced).toMatchObject({ status: "completed", reply: "reply:自动替代后的输入" });
      expect(env.driver.createInputs).toHaveLength(1);
      expect(env.driver.sendInputs).toHaveLength(2);
      expect(env.driver.sendInputs[1]!.target.nativeId).not.toBe("nat-1");
      expect(env.driver.sendInputs[1]!.history.map((turn) => turn.text)).toEqual([
        "可续接上下文", "reply:可续接上下文",
      ]);
      expect(env.service.getBinding("sess-1")).toMatchObject({ status: "ready", app });
      expect(env.service.getBinding("sess-1")?.generation).toBeGreaterThan(1);
    },
  );
});
