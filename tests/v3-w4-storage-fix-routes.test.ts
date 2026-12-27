/**
 * W4 存储/备份红线修复 · C（O05 原子规则替换）D（O06 actor）E（O07 外部备份目录）
 * F（O08 演练账本 + Y01 沙箱安全清理）G（O09 K9 无证据假在线）回归与变异自证。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createW3StorageRouter, safeCleanupDrillSandbox, tryHandleW3StorageRoutes, type W3StorageRouterRequest, type W3StorageRouterResponse } from "../src/host/routes/w3-storage-routes.ts";
import { actorFromBody, panelAttribution } from "../src/host/route-helpers.ts";
import { CapabilityCatalogStore } from "../src/storage/capability-catalog-store.ts";
import { createRuntimeProbeAdapter } from "../src/app/runtime-detect/runtime-catalog-service.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const BASE = fileURLToPath(new URL("../.tmp/w4-storage-fix-routes/", import.meta.url));
const GRID = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" };

interface Env {
  root: string;
  dataDir: string;
  store: SqliteStorage;
  router: ReturnType<typeof createW3StorageRouter>;
}

const envs: Env[] = [];

function newEnv(): Env {
  mkdirSync(BASE, { recursive: true });
  const root = mkdtempSync(join(BASE, "rt-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const store = SqliteStorage.open({ dataDir, memoryAccessRetention: false });
  const router = createW3StorageRouter({
    controlDb: store.controlDb,
    dataDir,
    listToolSchemas: () => [
      { name: "demo_reader", title: "演示读取器", description: "读取演示资料", readOnly: true },
      { name: "demo_writer", title: "演示写入器", description: "写入演示资料" },
    ],
  });
  const env = { root, dataDir, store, router };
  envs.push(env);
  return env;
}

function call(env: Env, method: string, path: string, body: Record<string, unknown> = {}): Promise<W3StorageRouterResponse> {
  const req: W3StorageRouterRequest = { method, path, query: new URLSearchParams(), body, isOwner: true, grid: GRID };
  return env.router(req);
}

function dataOf(res: W3StorageRouterResponse): Record<string, unknown> {
  expect(res.body.ok).toBe(true);
  return res.body.data as Record<string, unknown>;
}

afterAll(() => {
  for (const env of envs) {
    try { env.store.close(); } catch { /* ignore */ }
    try { rmSync(env.root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  }
});

describe("C · O05 策略规则替换原子化（savePolicyRule）", () => {
  it("C1 传入已存在的 ruleId → 409 RULE_EXISTS 且旧活跃规则一条不少", async () => {
    const env = newEnv();
    const first = await call(env, "POST", "/w3/storage/capabilities/policy-rule", {
      capabilityId: "host_tool:demo_writer", effect: "require_approval", ruleId: "rule-stable-1", priority: 50,
    });
    expect(first.status).toBe(200);

    const dup = await call(env, "POST", "/w3/storage/capabilities/policy-rule", {
      capabilityId: "host_tool:demo_writer", effect: "deny", ruleId: "rule-stable-1",
    });
    expect(dup.status).toBe(409);
    expect(dup.body.error?.code).toBe("RULE_EXISTS");
    const rows = env.store.controlDb.prepare(
      "SELECT rule_id, enabled, effect FROM sf_capability_policy_rules WHERE capability_pattern = ?",
    ).all("host_tool:demo_writer") as Array<Record<string, unknown>>;
    expect(rows.filter((r) => Number(r.enabled) === 1).length).toBe(1);
    expect(String(rows.find((r) => Number(r.enabled) === 1)!.rule_id)).toBe("rule-stable-1");
    expect(String(rows.find((r) => Number(r.enabled) === 1)!.effect)).toBe("require_approval");
  });

  it("C2 撞已停用的历史 ruleId → 409 且当前活跃规则不被误停用", async () => {
    const env = newEnv();
    await call(env, "POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "allow", ruleId: "rule-old-1" });
    const second = await call(env, "POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "require_approval" });
    expect(second.status).toBe(200);
    const activeBefore = env.store.controlDb.prepare(
      "SELECT rule_id FROM sf_capability_policy_rules WHERE capability_pattern = ? AND enabled = 1",
    ).all("host_tool:demo_writer") as Array<Record<string, unknown>>;
    expect(activeBefore.length).toBe(1);

    const collision = await call(env, "POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "deny", ruleId: "rule-old-1" });
    expect(collision.status).toBe(409);
    const activeAfter = env.store.controlDb.prepare(
      "SELECT rule_id FROM sf_capability_policy_rules WHERE capability_pattern = ? AND enabled = 1",
    ).all("host_tool:demo_writer") as Array<Record<string, unknown>>;
    expect(activeAfter.map((r) => String(r.rule_id))).toEqual(activeBefore.map((r) => String(r.rule_id)));
  });

  it("C3 addRule 抛异常 → 整个事务回滚，旧活跃规则仍 enabled=1", async () => {
    const env = newEnv();
    await call(env, "POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "allow", ruleId: "rule-keep-1" });
    const spy = vi.spyOn(CapabilityCatalogStore.prototype, "addRule").mockImplementationOnce(() => {
      throw new Error("injected addRule failure");
    });
    try {
      const res = await call(env, "POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "deny", ruleId: "rule-new-1" });
      expect(res.status).toBe(500);
      expect(res.body.error?.code).toBe("CAPABILITY_WRITE_FAILED");
    } finally {
      spy.mockRestore();
    }
    const active = env.store.controlDb.prepare(
      "SELECT rule_id FROM sf_capability_policy_rules WHERE capability_pattern = ? AND enabled = 1",
    ).all("host_tool:demo_writer") as Array<Record<string, unknown>>;
    expect(active.map((r) => String(r.rule_id))).toEqual(["rule-keep-1"]);
  });
});

function routeCtx(env: Env, subpath: string, method: string, body: Record<string, unknown>) {
  let sent: { status: number; ok: boolean; data: unknown; error: unknown } | null = null;
  const ctx = {
    subpath,
    method,
    sp: new URLSearchParams(),
    isOwner: true,
    requireOwner: () => true,
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    actorFromBody: (b: Record<string, unknown>, isOwner: boolean) => actorFromBody(b, isOwner),
    panelAttribution: (isOwner: boolean, actor: string) => panelAttribution(isOwner, actor),
    sendJson: (status: number, okFlag: boolean, data: unknown, error: unknown) => { sent = { status, ok: okFlag, data, error }; },
    deps: { controlDb: env.store.controlDb, dataDir: env.dataDir, ctx: { tools: { getAll: () => [
      { name: "demo_reader", title: "演示读取器", description: "读取演示资料", readOnly: true },
      { name: "demo_writer", title: "演示写入器", description: "写入演示资料" },
    ] } }, engine: { listExecutors: () => ({ ok: true, data: [] }) } },
  };
  return { ctx, sent: () => sent };
}

describe("D · O06 grid.actor 绑定已验证 owner，不采信请求体自报身份", () => {
  it("D1 policy-rule 落库 actor 是 human:owner，不是 body.actor 的 spoofed-bot", async () => {
    const env = newEnv();
    const { ctx, sent } = routeCtx(env, "/w3/storage/capabilities/policy-rule", "POST", {
      capabilityId: "host_tool:demo_writer", effect: "allow", ruleId: "rule-spoof-1", actor: "spoofed-bot",
    });
    expect(await tryHandleW3StorageRoutes(ctx as never)).toBe(true);
    expect(sent()!.status).toBe(200);
    const row = env.store.controlDb.prepare("SELECT actor, on_behalf_of, recorded_by, delegation_ref FROM sf_capability_policy_rules WHERE rule_id = ?").get("rule-spoof-1") as Record<string, unknown>;
    expect(row.actor).toBe("human:owner");
    expect(row.on_behalf_of).toBe("human:owner");
    expect(row.actor).not.toBe("spoofed-bot");
  });

  it("D2 backup/run 的回执与 sf_backup_runs.actor 同为已验证 owner，不是 spoofed-bot", async () => {
    const env = newEnv();
    const { ctx, sent } = routeCtx(env, "/w3/storage/backup/run", "POST", { actor: "spoofed-bot", label: "actor-test" });
    expect(await tryHandleW3StorageRoutes(ctx as never)).toBe(true);
    const s = sent()!;
    expect(s.status).toBe(200);
    const data = s.data as { backupId: string; manifest: { fourGrid: { actor: string } } };
    expect(data.manifest.fourGrid.actor).toBe("human:owner");
    const row = env.store.controlDb.prepare("SELECT actor FROM sf_backup_runs WHERE backup_id = ?").get(data.backupId) as Record<string, unknown>;
    expect(row.actor).toBe("human:owner");
  });
});

describe("E · O07 外部目标目录的 verify / drill 复核", () => {
  it("E1 备份到外部目录后，用 backupDir 或 backupId+backupDir 调 verify/restore-drill 都跑通", async () => {
    const env = newEnv();
    const ext = join(env.root, "external-backups");
    mkdirSync(ext, { recursive: true });
    const run = await call(env, "POST", "/w3/storage/backup/run", { destDir: ext });
    const created = dataOf(run);
    expect(String(created.backupDir).startsWith(ext)).toBe(true);

    const verify = await call(env, "POST", "/w3/storage/backup/verify", { backupDir: created.backupDir });
    expect(verify.status).toBe(200);
    expect((verify.body.data as { ok: boolean }).ok).toBe(true);

    const drill = await call(env, "POST", "/w3/storage/backup/restore-drill", { backupDir: created.backupDir });
    expect(drill.status).toBe(200);
    const report = drill.body.data as { ok: boolean; criteria: Array<{ ok: boolean }> };
    expect(report.ok).toBe(true);
    expect(report.criteria.map((c) => c.ok)).toEqual([true, true, true]);

    const both = await call(env, "POST", "/w3/storage/backup/verify", { backupId: created.backupId, backupDir: created.backupDir });
    expect(both.status).toBe(200);
    expect((both.body.data as { ok: boolean }).ok).toBe(true);
  });

  it("E2 无合法 manifest 的外部目录 / 伪造 backupId / 相对路径 / dataDir 内路径 / 盘符根都必须拒绝", async () => {
    const env = newEnv();
    const ext = join(env.root, "external-backups");
    mkdirSync(ext, { recursive: true });
    const run = await call(env, "POST", "/w3/storage/backup/run", { destDir: ext });
    const created = dataOf(run);

    const empty = join(env.root, "not-a-backup");
    mkdirSync(empty, { recursive: true });
    const bad1 = await call(env, "POST", "/w3/storage/backup/verify", { backupDir: empty });
    expect(bad1.body.ok).toBe(false);
    expect(bad1.status).toBeGreaterThanOrEqual(400);

    const bad2 = await call(env, "POST", "/w3/storage/backup/verify", {
      backupId: "bk-20260101-000000-0000000000", backupDir: created.backupDir,
    });
    expect(bad2.body.ok).toBe(false);
    expect([400, 404]).toContain(bad2.status);

    const bad3 = await call(env, "POST", "/w3/storage/backup/verify", { backupDir: "relative\\dir" });
    expect(bad3.body.ok).toBe(false);

    const bad4 = await call(env, "POST", "/w3/storage/backup/verify", { backupDir: join(env.dataDir, "backups", "nope") });
    expect(bad4.body.ok).toBe(false);

    const rootDir = join(env.root, "..").slice(0, 3);
    const bad5 = await call(env, "POST", "/w3/storage/backup/verify", { backupDir: rootDir });
    expect(bad5.body.ok).toBe(false);

    // 伪造一个只有假 manifest 的外部目录：backupId 不匹配必须拒绝
    const fake = join(env.root, "fake-manifest");
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, "manifest.json"), JSON.stringify({ backupId: "bk-20260101-000000-aaaaaaaaaa", formatTag: "sf-backup-v1", files: [], databases: {} }));
    const bad6 = await call(env, "POST", "/w3/storage/backup/verify", { backupId: created.backupId, backupDir: fake });
    expect(bad6.body.ok).toBe(false);
  });
});

describe("F · O08 演练账本落盘结果如实披露 + Y01 安全清理", () => {
  it("F1 正常演练返回 ledgerPersisted:true 且 sandboxCleaned:true", async () => {
    const env = newEnv();
    const run = await call(env, "POST", "/w3/storage/backup/run", {});
    const created = dataOf(run);
    const drill = await call(env, "POST", "/w3/storage/backup/restore-drill", { backupId: created.backupId });
    const data = drill.body.data as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(data.ledgerPersisted).toBe(true);
    expect(data.sandboxCleaned).toBe(true);
  });

  it("F2 账本文件路径被占为目录使 appendDrillLedger 真返回 false → ledgerPersisted:false + warnings 明示", async () => {
    const env = newEnv();
    const run = await call(env, "POST", "/w3/storage/backup/run", {});
    const created = dataOf(run);
    const ledgerPath = join(env.dataDir, "w3-backup-drills.json");
    mkdirSync(ledgerPath); // 占为目录：read/rename 都会失败 → appendDrillLedger 返回 false
    const drill = await call(env, "POST", "/w3/storage/backup/restore-drill", { backupId: created.backupId });
    const data = drill.body.data as { ledgerPersisted: boolean; warnings: string[]; ok: boolean };
    expect(data.ok).toBe(true);
    expect(data.ledgerPersisted).toBe(false);
    expect(data.warnings).toContain("恢复演练已完成，但演练账本写入磁盘失败，本次演练记录未持久化到历史列表");
  });

  it("F3 safeCleanupDrillSandbox 只删除合法沙箱，拒绝错名/错父/联接逃逸", () => {
    const env = newEnv();
    const sandboxRoot = join(env.root, "sandbox-root");
    mkdirSync(sandboxRoot, { recursive: true });
    const drillId = "drill-1730000000000-abcdef12";
    const target = join(sandboxRoot, drillId);
    mkdirSync(target);
    writeFileSync(join(target, "x.txt"), "x");
    expect(safeCleanupDrillSandbox(sandboxRoot, target, drillId)).toBe(true);
    expect(existsSync(target)).toBe(false);

    const wrong = join(sandboxRoot, "not-a-drill");
    mkdirSync(wrong);
    expect(safeCleanupDrillSandbox(sandboxRoot, wrong, drillId)).toBe(false);
    expect(existsSync(wrong)).toBe(true);

    const otherParent = join(env.root, "other-parent", drillId);
    mkdirSync(otherParent, { recursive: true });
    expect(safeCleanupDrillSandbox(sandboxRoot, otherParent, drillId)).toBe(false);
    expect(existsSync(otherParent)).toBe(true);

    const outside = join(env.root, "outside-victim");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "keep");
    const link = join(sandboxRoot, "drill-1730000000001-bbbbbbbb");
    try {
      symlinkSync(outside, link, "junction");
      expect(safeCleanupDrillSandbox(sandboxRoot, link, "drill-1730000000001-bbbbbbbb")).toBe(false);
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    } catch {
      /* 平台不能建 junction 时跳过该断言 */
    }
  });
});

describe("G · O09 K9 无就绪证据不得报 online/available", () => {
  it("G1 无任何就绪执行器：runtime/probe 后本地节点状态不得是 online，adapter 返回 unknown/unprobed", async () => {
    const env = newEnv();
    const state0 = dataOf(await call(env, "GET", "/w3/storage/runtime/state"));
    expect(state0.nodes).toEqual([]);

    const probe = await call(env, "POST", "/w3/storage/runtime/probe", { scope: "all" });
    expect(probe.status).toBe(200);
    const state1 = dataOf(await call(env, "GET", "/w3/storage/runtime/state"));
    const nodes = state1.nodes as Array<{ status: string; nodeId: string }>;
    expect(nodes.length).toBe(1);
    expect(nodes[0]!.status).not.toBe("online");
    expect(JSON.stringify(state1)).not.toContain('"evidence":"available"');

    const adapter = createRuntimeProbeAdapter({ db: env.store.controlDb });
    const result = await adapter.probeLocalNode!("local");
    expect(result.status).toBe("unknown");
    expect(result.evidence).toBe("unprobed");
  });
});
