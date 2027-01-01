import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  COMMON_RUNTIME_ERROR_CODES,
  RUNTIME_ERROR_FALLBACK,
  RUNTIME_ERROR_MESSAGES,
  RuntimeCatalogError,
  RuntimeCatalogService,
  describeNodeStatus,
  describeRuntimeError,
  type ProbePort,
} from "../src/app/runtime-detect/runtime-catalog-service.ts";
import {
  PartnerAssistService,
  scoreRuntimeCandidate,
  type ApplyPort,
} from "../src/app/runtime-detect/partner-assist-service.ts";
import { RUNTIME_DETECT_PREFIX, createRuntimeDetectRouter } from "../src/host/routes/runtime-detect-routes.ts";

const CONTROL_DIR = fileURLToPath(new URL("../src/storage/migrations/control/", import.meta.url));
const DRAFT_DIR = fileURLToPath(new URL("../migration-handoff/wb-k9/", import.meta.url));
const FORBIDDEN_TERMS = ["bind_root", "project.root.bind", "chmod"];

const opened: SqlDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) {
    try { db.close(); } catch { /* ignore */ }
  }
});

/** 按任务书：:memory: 开 foreign_keys，先按文件名排序跑全部正式 control .sql，再只跑正式目录里尚不存在的草稿 .sql.draft。 */
function openRuntimeDb(): SqlDatabase {
  const db = openSqlite(":memory:", { profile: "ephemeral" });
  opened.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  const official = readdirSync(CONTROL_DIR).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  const officialNames = new Set(official);
  for (const name of official) db.exec(readFileSync(join(CONTROL_DIR, name), "utf8"));
  const drafts = readdirSync(DRAFT_DIR).filter((name) => /^\d+_.+\.sql\.draft$/.test(name)).sort();
  for (const name of drafts) {
    if (officialNames.has(name.slice(0, -".draft".length))) continue;
    db.exec(readFileSync(join(DRAFT_DIR, name), "utf8"));
  }
  return db;
}

function columnInfo(db: SqlDatabase, table: string): Array<{ name: string; notnull: number; pk: number }> {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>).map((row) => ({
    name: String(row.name),
    notnull: Number(row.notnull),
    pk: Number(row.pk),
  }));
}

function markOnline(db: SqlDatabase, ...nodeIds: string[]): void {
  for (const nodeId of nodeIds) {
    db.prepare("UPDATE sf_runtime_node_catalog SET status = 'online' WHERE node_id = ?").run(nodeId);
  }
}

/** 四目标各自有不同优胜者的测试数据。 */
function seedWorld(db: SqlDatabase): RuntimeCatalogService {
  const catalog = new RuntimeCatalogService(db);
  catalog.registerNode({ nodeId: "local-1", label: "本机", kind: "local", latencyMs: 300, priority: 1 });
  catalog.registerNode({ nodeId: "cloud-1", label: "云端一", kind: "cloud", latencyMs: 150, priority: 1 });
  catalog.registerNode({ nodeId: "remote-1", label: "机房", kind: "remote_ssh", latencyMs: 50, priority: 3 });
  catalog.registerNode({ nodeId: "cloud-2", label: "云端二", kind: "cloud", latencyMs: 900, priority: 0 });
  catalog.registerModel({ nodeId: "cloud-2", modelKey: "m-cheap", label: "省钱模型", agentKind: "dsh", qualityScore: 40, costTier: "cheap" });
  catalog.registerModel({ nodeId: "cloud-1", modelKey: "m-quality", label: "高质量模型", agentKind: "dsh", qualityScore: 99, costTier: "premium" });
  catalog.registerModel({ nodeId: "local-1", modelKey: "m-local", label: "本机好模型", agentKind: "dsh", qualityScore: 75, costTier: "standard" });
  catalog.registerModel({ nodeId: "remote-1", modelKey: "m-fast", label: "飞快模型", agentKind: "dsh", qualityScore: 60, costTier: "standard" });
  catalog.registerModel({ nodeId: "cloud-1", modelKey: "m-premium", label: "高端模型", agentKind: "dsh", qualityScore: 90, costTier: "premium" });
  markOnline(db, "local-1", "cloud-1", "remote-1", "cloud-2");
  return catalog;
}

function makeProbe(): ProbePort {
  return {
    async listLocalModels() { return []; },
    async probeNode() { return { status: "online" as const }; },
    async probeModel() { return { available: true }; },
  };
}

function makeRouter(db: SqlDatabase, probe: ProbePort = makeProbe()) {
  const catalog = new RuntimeCatalogService(db, { probe });
  const assist = new PartnerAssistService(db);
  let applied = 0;
  const applyPort: ApplyPort = {
    async applyDefaultModel() { applied += 1; return { ok: true }; },
  };
  const router = createRuntimeDetectRouter({ catalog, assist, applyPort });
  return { router, catalog, assist, applyPort, getApplied: () => applied };
}

function ensureNoForbidden(json: string): void {
  for (const term of FORBIDDEN_TERMS) expect(json.toLowerCase()).not.toContain(term.toLowerCase());
}

describe("迁移草稿与账本结构", () => {
  it("正式 control 全部迁移与两份草稿在 :memory: 一次跑通，foreign_key_check 0 违规，四张账本表与契约列齐全", () => {
    const db = openRuntimeDb();
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name));
    for (const table of ["sf_runtime_node_catalog", "sf_runtime_models", "sf_runtime_probe_runs", "sf_runtime_assist_plans"]) {
      expect(tables.has(table), table).toBe(true);
    }
    expect(columnInfo(db, "sf_runtime_node_catalog").map((row) => row.name)).toEqual(expect.arrayContaining([
      "node_id", "label", "kind", "endpoint_hint", "status", "last_checked_at", "capabilities_json", "created_at", "updated_at",
    ]));
    expect(columnInfo(db, "sf_runtime_models").map((row) => row.name)).toEqual(expect.arrayContaining([
      "model_key", "node_id", "label", "agent_kind", "enabled", "quality_score", "cost_tier", "last_checked_at",
    ]));
    expect(columnInfo(db, "sf_runtime_models").filter((row) => row.pk > 0).sort((a, b) => a.pk - b.pk).map((row) => row.name))
      .toEqual(["node_id", "model_key"]);
    expect(columnInfo(db, "sf_runtime_probe_runs").map((row) => row.name)).toEqual(expect.arrayContaining([
      "probe_id", "scope", "target_id", "status", "summary_json", "actor", "created_at",
    ]));
    expect(columnInfo(db, "sf_runtime_assist_plans").map((row) => row.name)).toEqual(expect.arrayContaining([
      "plan_id", "idempotency_key", "node_id", "model_key", "agent_kind", "steps_json", "status",
      "fail_code", "fail_message_zh", "actor", "on_behalf_of", "delegation_ref", "created_at", "updated_at",
    ]));
    const fks = db.prepare("PRAGMA foreign_key_list(sf_runtime_models)").all() as Array<Record<string, unknown>>;
    expect(fks.some((row) => row.table === "sf_runtime_node_catalog" && row.from === "node_id" && row.to === "node_id")).toBe(true);
  });

  it("草稿 DDL 可重复执行，且没有覆盖 0015 的既有 sf_runtime_nodes（撞名处置：新表用 sf_runtime_node_catalog）", () => {
    const db = openRuntimeDb();
    const draft = readFileSync(join(DRAFT_DIR, "0072_v87_runtime_node_catalog.sql.draft"), "utf8");
    expect(() => db.exec(draft)).not.toThrow();
    expect(columnInfo(db, "sf_runtime_nodes").map((row) => row.name)).toContain("name");
    expect(columnInfo(db, "sf_runtime_nodes").map((row) => row.name)).not.toContain("label");
    expect(draft).toContain("CREATE TABLE IF NOT EXISTS sf_runtime_node_catalog");
    expect(draft).toContain("sf_runtime_nodes");
  });
});

describe("错误码人话映射", () => {
  it("至少 8 种常见码、四条示例逐字一致，未知码只给通用中文兜底不回显原串", () => {
    expect(Object.keys(RUNTIME_ERROR_MESSAGES).length).toBeGreaterThanOrEqual(8);
    for (const code of COMMON_RUNTIME_ERROR_CODES) expect(RUNTIME_ERROR_MESSAGES[code]).toBeTruthy();
    expect(describeRuntimeError("NODE_UNREACHABLE")).toBe("这台设备暂时连不上，可以先在本机继续工作");
    expect(describeRuntimeError("MODEL_QUOTA_EXHAUSTED")).toBe("这个模型的额度用完了，可以换一个模型继续");
    expect(describeRuntimeError("MODEL_TIMEOUT")).toBe("模型这次响应超时了，稍后重试或换个模型");
    expect(describeRuntimeError("AUTH_MISSING")).toBe("这个模型还没填好密钥，需要你先补上");
    const raw = "Error: ENOENT C:\\secret\\config.json SQLITE_ERROR " + "sk-" + "A".repeat(24);
    expect(describeRuntimeError(raw)).toBe(RUNTIME_ERROR_FALLBACK);
    expect(describeRuntimeError(raw)).not.toContain("ENOENT");
    expect(describeRuntimeError(raw)).not.toContain("C:\\");
    expect(describeRuntimeError(undefined)).toBe(RUNTIME_ERROR_FALLBACK);
    for (const message of Object.values(RUNTIME_ERROR_MESSAGES)) {
      expect(message).toMatch(/\p{Script=Han}/u);
      expect(message).not.toMatch(/[A-Za-z]/);
      expect(message).not.toContain("您");
      ensureNoForbidden(message);
    }
  });

  it("节点四态都有人话说明且未知态有兜底", () => {
    for (const status of ["online", "offline", "degraded", "unknown"]) {
      expect(describeNodeStatus(status)).toMatch(/\p{Script=Han}/u);
    }
    expect(describeNodeStatus("something-weird")).toBe(describeNodeStatus("unknown"));
  });
});

describe("RuntimeCatalogService 账本与探测聚合", () => {
  it("节点与模型注册：created_at 保留、updated_at 更新、enabled 可切换", () => {
    const db = openRuntimeDb();
    let clock = "2026-12-25T00:00:00.000Z";
    const catalog = new RuntimeCatalogService(db, { now: () => clock });
    const first = catalog.registerNode({ nodeId: "n1", label: "甲设备", kind: "local", capabilities: ["a"], latencyMs: 10, priority: 2 });
    expect(first.createdAt).toBe(clock);
    clock = "2026-12-25T01:00:00.000Z";
    const second = catalog.registerNode({ nodeId: "n1", label: "乙设备", kind: "local" });
    expect(second.createdAt).toBe("2026-12-25T00:00:00.000Z");
    expect(second.updatedAt).toBe(clock);
    expect(second.label).toBe("乙设备");
    expect(second.capabilities).toEqual(["a"]);
    expect(catalog.listNodes()).toHaveLength(1);
    const model = catalog.registerModel({ nodeId: "n1", modelKey: "k1", label: "模型一", agentKind: "dsh", qualityScore: 88, costTier: "cheap" });
    expect(model.enabled).toBe(true);
    expect(catalog.listModels({ enabledOnly: true })).toHaveLength(1);
    expect(catalog.setModelEnabled("n1", "k1", false).enabled).toBe(false);
    expect(catalog.listModels({ enabledOnly: true })).toHaveLength(0);
    expect(catalog.listModels()).toHaveLength(1);
    expect(catalog.ensureLocalNode().nodeId).toBe("n1");
  });

  it("probeAll：成功探测落 status/last_checked_at，写一条 all/completed 的 probe run 与 summary", async () => {
    const db = openRuntimeDb();
    let clock = "2026-12-25T00:00:00.000Z";
    const calls = { list: 0, node: 0, model: 0 };
    const probe: ProbePort = {
      async listLocalModels() {
        calls.list += 1;
        return [{ modelKey: "m1", label: "模型一", agentKind: "dsh", qualityScore: 88, costTier: "cheap" }, { modelKey: "m2", label: "模型二", agentKind: "dsh" }];
      },
      async probeNode(nodeId: string) {
        calls.node += 1;
        return { status: "online", capabilities: ["run"], latencyMs: 120, models: [{ modelKey: "m3", label: "远程模型", agentKind: "dsh" }] };
      },
      async probeModel() { calls.model += 1; return { available: true }; },
    };
    const catalog = new RuntimeCatalogService(db, { probe, now: () => clock });
    catalog.registerNode({ nodeId: "local", label: "本机", kind: "local" });
    catalog.registerNode({ nodeId: "cloud", label: "云端", kind: "cloud" });
    clock = "2026-12-25T02:00:00.000Z";
    const run = await catalog.probeAll("tester");
    expect(run.scope).toBe("all");
    expect(run.status).toBe("completed");
    expect(run.actor).toBe("tester");
    expect(calls.list).toBe(1);
    expect(calls.node).toBe(1);
    expect(calls.model).toBe(3);
    const nodes = catalog.listNodes();
    expect(nodes.every((node) => node.status === "online" && node.lastCheckedAt === clock && node.createdAt === "2026-12-25T00:00:00.000Z")).toBe(true);
    expect(nodes.find((node) => node.nodeId === "cloud")?.capabilities).toEqual(["run"]);
    expect(catalog.listModels()).toHaveLength(3);
    const runs = catalog.listProbeRuns(5);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.probeId).toBe(run.probeId);
    expect(runs[0]?.summary.totalNodes).toBe(2);
    expect(runs[0]?.summary.onlineNodes).toBe(2);
    expect(runs[0]?.summary.checkedModels).toBe(3);
    expect(runs[0]?.summary.availableModels).toBe(3);
    expect(catalog.getProbeRun(run.probeId)?.summary.messageZh).toContain("检查完成");
  });

  it("probeAll 部分失败：失败节点标 offline/degraded 并带人话说明，已有模型一条不丢不清空", async () => {
    const db = openRuntimeDb();
    const catalog = new RuntimeCatalogService(db);
    catalog.registerNode({ nodeId: "local", label: "本机", kind: "local" });
    catalog.registerNode({ nodeId: "cloud", label: "云端", kind: "cloud" });
    catalog.registerModel({ nodeId: "local", modelKey: "m-local", label: "本机模型", agentKind: "dsh" });
    catalog.registerModel({ nodeId: "cloud", modelKey: "m-cloud", label: "云端模型", agentKind: "dsh", enabled: true });
    markOnline(db, "local", "cloud");
    const beforeModels = catalog.listModels();
    const probe: ProbePort = {
      async listLocalModels() { return [{ modelKey: "m-local", label: "本机模型", agentKind: "dsh" }]; },
      async probeNode() { throw Object.assign(new Error("connect ECONNREFUSED C:\\secret\\config"), { code: "NODE_UNREACHABLE" }); },
      async probeModel() { return { available: true }; },
    };
    const svc = new RuntimeCatalogService(db, { probe, now: () => "2026-12-25T03:00:00.000Z" });
    const run = await svc.probeAll("tester");
    expect(run.status).toBe("partial");
    const cloud = svc.getNode("cloud");
    expect(cloud?.status).toBe("offline");
    expect(cloud?.lastCheckedAt).toBe("2026-12-25T03:00:00.000Z");
    expect(run.summary.nodes.find((node) => node.nodeId === "cloud")?.messageZh).toBe(describeRuntimeError("NODE_UNREACHABLE"));
    expect(svc.listModels()).toHaveLength(beforeModels.length);
    expect(svc.getModel("cloud", "m-cloud")?.enabled).toBe(true);
    expect(svc.getModel("cloud", "m-cloud")?.lastCheckedAt).toBeNull();
    const runJson = JSON.stringify(run);
    expect(runJson).not.toContain("ECONNREFUSED");
    expect(runJson).not.toContain("C:\\");
  });

  it("probeNode 返回 degraded 时节点记 degraded 并附人话说明；single_node/single_model 记录 scope 与 target_id", async () => {
    const db = openRuntimeDb();
    const catalog = new RuntimeCatalogService(db);
    catalog.registerNode({ nodeId: "node-a", label: "节点甲", kind: "lan_dsh" });
    catalog.registerModel({ nodeId: "node-a", modelKey: "k1", label: "模型一", agentKind: "dsh" });
    let available = false;
    const probe: ProbePort = {
      async listLocalModels() { return []; },
      async probeNode() { return { status: "degraded", errorCode: "NODE_DEGRADED" }; },
      async probeModel() { return available ? { available: true } : { available: false, errorCode: "MODEL_TIMEOUT" }; },
    };
    const svc = new RuntimeCatalogService(db, { probe, now: () => "2026-12-25T04:00:00.000Z" });
    const run = await svc.probeSingleNode("node-a", "tester");
    expect(run.scope).toBe("single_node");
    expect(run.targetId).toBe("node-a");
    expect(run.status).toBe("partial");
    expect(svc.getNode("node-a")?.status).toBe("degraded");
    expect(run.summary.nodes[0]?.messageZh).toBe(describeRuntimeError("NODE_DEGRADED"));
    const modelRun = await svc.probeSingleModel("node-a", "k1", "tester");
    expect(modelRun.scope).toBe("single_model");
    expect(modelRun.targetId).toBe("node-a:k1");
    expect(modelRun.status).toBe("failed");
    expect(modelRun.summary.availableModels).toBe(0);
    expect(modelRun.summary.nodes[0]?.messageZh).toBe(describeRuntimeError("MODEL_TIMEOUT"));
    expect(svc.getModel("node-a", "k1")?.lastCheckedAt).toBe("2026-12-25T04:00:00.000Z");
    available = true;
    const okRun = await svc.probeSingleModel("node-a", "k1", "tester");
    expect(okRun.status).toBe("completed");
    await expect(svc.probeSingleNode("ghost")).rejects.toMatchObject({ code: "NODE_NOT_FOUND" });
    await expect(svc.probeSingleModel("node-a", "ghost")).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
  });
});

describe("PartnerAssistService recommendPlan 四目标打分", () => {
  it("low_cost 优先 cost_tier=cheap", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const result = assist.recommendPlan({ goal: "low_cost", idempotencyKey: "g-low_cost" });
    expect(result.ok).toBe(true);
    expect(result.plan?.modelKey).toBe("m-cheap");
    expect(result.plan?.nodeId).toBe("cloud-2");
  });

  it("quality 优先 quality_score 最高", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const result = new PartnerAssistService(db).recommendPlan({ goal: "quality", idempotencyKey: "g-quality" });
    expect(result.plan?.modelKey).toBe("m-quality");
    expect(result.plan?.nodeId).toBe("cloud-1");
  });

  it("local_private 优先本机 local 节点", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const result = new PartnerAssistService(db).recommendPlan({ goal: "local_private", idempotencyKey: "g-local" });
    expect(result.plan?.modelKey).toBe("m-local");
    expect(result.plan?.nodeId).toBe("local-1");
  });

  it("fast 按节点延迟排序（priority 次之）", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const result = new PartnerAssistService(db).recommendPlan({ goal: "fast", idempotencyKey: "g-fast" });
    expect(result.plan?.modelKey).toBe("m-fast");
    expect(result.plan?.nodeId).toBe("remote-1");
    expect(scoreRuntimeCandidate("fast", { qualityScore: 60, costTier: "standard", nodeKind: "remote_ssh", latencyMs: 50, priority: 3 }))
      .toBeGreaterThan(scoreRuntimeCandidate("fast", { qualityScore: 99, costTier: "premium", nodeKind: "cloud", latencyMs: 150, priority: 1 }));
  });

  it("auto 综合分最高；四个目标各自命中不同候选（打分不是常数）", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const chosen = new Set<string>();
    for (const goal of ["low_cost", "quality", "local_private", "fast"] as const) {
      const result = assist.recommendPlan({ goal, idempotencyKey: `g-auto-${goal}` });
      expect(result.ok).toBe(true);
      chosen.add(`${result.plan?.nodeId}/${result.plan?.modelKey}`);
    }
    expect(chosen.size).toBe(4);
    const auto = assist.recommendPlan({ goal: "auto", idempotencyKey: "g-auto-again" });
    expect(auto.plan?.modelKey).toBe("m-local");
  });

  it("preferredModelKey 可用时优先匹配，excludeNodeIds 生效，preferred 不存在时回落正常打分", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const pref = assist.recommendPlan({ goal: "low_cost", idempotencyKey: "g-pref", preferredModelKey: "m-quality" });
    expect(pref.plan?.modelKey).toBe("m-quality");
    const excluded = assist.recommendPlan({ goal: "low_cost", idempotencyKey: "g-excl", excludeNodeIds: ["cloud-2"] });
    expect(excluded.plan?.modelKey).toBe("m-local");
    const missingPref = assist.recommendPlan({ goal: "low_cost", idempotencyKey: "g-pref-miss", preferredModelKey: "no-such-model" });
    expect(missingPref.plan?.modelKey).toBe("m-cheap");
  });

  it("同 idempotencyKey 幂等：同 planId、同一条、不重复建", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const first = assist.recommendPlan({ goal: "quality", idempotencyKey: "same-key" });
    const second = assist.recommendPlan({ goal: "low_cost", idempotencyKey: "same-key" });
    expect(second.created).toBe(false);
    expect(second.plan?.planId).toBe(first.plan?.planId);
    expect(second.plan?.goal).toBe("quality");
    const count = (db.prepare("SELECT COUNT(*) AS c FROM sf_runtime_assist_plans").get() as { c: number }).c;
    expect(Number(count)).toBe(1);
  });

  it("无可用模型时返回人话失败 NO_AVAILABLE_MODEL，不建方案", () => {
    const db = openRuntimeDb();
    const assist = new PartnerAssistService(db);
    const result = assist.recommendPlan({ goal: "quality", idempotencyKey: "empty" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("NO_AVAILABLE_MODEL");
    expect(result.messageZh).toBe(describeRuntimeError("NO_AVAILABLE_MODEL"));
    expect(result.plan).toBeNull();
    expect(Number((db.prepare("SELECT COUNT(*) AS c FROM sf_runtime_assist_plans").get() as { c: number }).c)).toBe(0);
  });

  it("最多 3 步人话步骤，stepId/label/status 齐全，label/message 无工程术语", () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const result = new PartnerAssistService(db).recommendPlan({ goal: "quality", idempotencyKey: "steps", targetBotId: "bot-7" });
    const plan = result.plan;
    expect(plan?.steps.length).toBeLessThanOrEqual(3);
    expect(plan?.steps.length).toBeGreaterThan(0);
    for (const step of plan?.steps ?? []) {
      expect(Object.keys(step).sort()).toEqual(["label", "status", "stepId"]);
      expect(step.status).toBe("pending");
      expect(step.label.length).toBeGreaterThan(0);
    }
    const all = plan?.steps.map((step) => step.label).join(" ") ?? "";
    expect(all).toContain("启用模型");
    expect(all).toContain("新任务默认位置");
    expect(all).toContain("连通自检");
    expect(all).toContain("bot-7");
    expect(plan?.label).toContain("一键帮配方案");
    expect(plan?.message.length).toBeGreaterThan(0);
    ensureNoForbidden(JSON.stringify(result));
  });
});

describe("PartnerAssistService applyPlan", () => {
  it("成功：proposed→applying→applied，applyPort 在事务外被调用", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const rec = assist.recommendPlan({ goal: "quality", idempotencyKey: "apply-ok", targetBotId: "bot-x" });
    const planId = rec.plan?.planId as string;
    let inTransaction: boolean | undefined;
    let received: unknown;
    let calls = 0;
    const port: ApplyPort = {
      async applyDefaultModel(input) {
        calls += 1;
        inTransaction = db.isTransaction;
        received = input;
        return { ok: true };
      },
    };
    const result = await assist.applyPlan(planId, port);
    expect(result.ok).toBe(true);
    expect(result.code).toBe("APPLIED");
    expect(calls).toBe(1);
    expect(inTransaction).toBe(false);
    expect(received).toEqual({ nodeId: "cloud-1", modelKey: "m-quality", agentKind: "dsh", targetBotId: "bot-x" });
    const after = assist.getPlan(planId);
    expect(after?.status).toBe("applied");
    expect(after?.steps.every((step) => step.status === "done")).toBe(true);
    expect(after?.failCode).toBeNull();
    expect(after?.failMessageZh).toBeNull();
    expect((db.prepare("SELECT status FROM sf_runtime_assist_plans WHERE plan_id = ?").get(planId) as { status: string }).status).toBe("applied");
  });

  it("端口失败：状态 failed，fail_code/fail_message_zh 为中文人话，返回 ok:false 不谎报", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const planId = assist.recommendPlan({ goal: "quality", idempotencyKey: "apply-fail" }).plan?.planId as string;
    const result = await assist.applyPlan(planId, { async applyDefaultModel() { return { ok: false, errorCode: "MODEL_QUOTA_EXHAUSTED" }; } });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("MODEL_QUOTA_EXHAUSTED");
    expect(result.messageZh).toBe("这个模型的额度用完了，可以换一个模型继续");
    const after = assist.getPlan(planId);
    expect(after?.status).toBe("failed");
    expect(after?.failCode).toBe("MODEL_QUOTA_EXHAUSTED");
    expect(after?.failMessageZh).toBe("这个模型的额度用完了，可以换一个模型继续");
    expect(after?.message).toBe("这个模型的额度用完了，可以换一个模型继续");
    expect(after?.steps.every((step) => step.status === "pending")).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/sql|sqlite|C:\\\\/i);
  });

  it("端口抛含路径/SQL 的英文异常：脱敏为中文兜底，绝不回显原始异常", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const planId = assist.recommendPlan({ goal: "quality", idempotencyKey: "apply-throw" }).plan?.planId as string;
    const result = await assist.applyPlan(planId, {
      async applyDefaultModel() {
        throw Object.assign(new Error("open C:\\secret\\control.sqlite: SELECT * FROM sf_runtime_assist_plans failed"), { code: "ECONNREFUSED" });
      },
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("UNKNOWN_ERROR");
    expect(result.messageZh).toBe(describeRuntimeError("UNKNOWN_ERROR"));
    const json = JSON.stringify(result);
    expect(json).not.toContain("ECONNREFUSED");
    expect(json).not.toContain("C:\\secret");
    expect(json.toLowerCase()).not.toContain("select");
    expect(assist.getPlan(planId)?.status).toBe("failed");
    expect(assist.getPlan(planId)?.failMessageZh).toBe(describeRuntimeError("UNKNOWN_ERROR"));
  });

  it("状态机：重复 apply 不重调端口、dismissed 不可 apply、applying 期间并发保护", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const assist = new PartnerAssistService(db);
    const firstId = assist.recommendPlan({ goal: "quality", idempotencyKey: "sm-1" }).plan?.planId as string;
    let calls = 0;
    const port: ApplyPort = { async applyDefaultModel() { calls += 1; return { ok: true }; } };
    await assist.applyPlan(firstId, port);
    const again = await assist.applyPlan(firstId, port);
    expect(again.ok).toBe(true);
    expect(again.code).toBe("ALREADY_APPLIED");
    expect(calls).toBe(1);
    const dismissedId = assist.recommendPlan({ goal: "quality", idempotencyKey: "sm-2" }).plan?.planId as string;
    expect(assist.dismissPlan(dismissedId)?.status).toBe("dismissed");
    const blocked = await assist.applyPlan(dismissedId, port);
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("PLAN_DISMISSED");
    expect(calls).toBe(1);
    const concurrentId = assist.recommendPlan({ goal: "quality", idempotencyKey: "sm-3" }).plan?.planId as string;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered = 0;
    const slowPort: ApplyPort = { async applyDefaultModel() { entered += 1; await gate; return { ok: true }; } };
    const running = assist.applyPlan(concurrentId, slowPort);
    const during = await assist.applyPlan(concurrentId, slowPort);
    expect(during.code).toBe("PLAN_IN_PROGRESS");
    expect(entered).toBe(1);
    release();
    expect((await running).ok).toBe(true);
  });
});

describe("runtime-detect-routes 权限与返回", () => {
  it("非 isOwner 的写操作 403 且不改状态；查询与 assist/recommend 纯预演放行", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const { router } = makeRouter(db);
    const probeBefore = Number((db.prepare("SELECT COUNT(*) AS c FROM sf_runtime_probe_runs").get() as { c: number }).c);
    const deniedProbe = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/probe`, body: {}, isOwner: false });
    expect(deniedProbe.status).toBe(403);
    expect(deniedProbe.body.ok).toBe(false);
    expect(deniedProbe.body.error?.code).toBe("OWNER_REQUIRED");
    expect(Number((db.prepare("SELECT COUNT(*) AS c FROM sf_runtime_probe_runs").get() as { c: number }).c)).toBe(probeBefore);
    const deniedApply = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/x/apply`, body: {}, isOwner: false });
    expect(deniedApply.status).toBe(403);
    const deniedDismiss = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/x/dismiss`, body: {}, isOwner: false });
    expect(deniedDismiss.status).toBe(403);
    const nodes = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/nodes`, isOwner: false });
    expect(nodes.status).toBe(200);
    expect((nodes.body.data as { nodes: unknown[] }).nodes.length).toBe(4);
    const preview = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/recommend`, body: { goal: "quality", idempotencyKey: "route-preview" }, isOwner: false });
    expect(preview.status).toBe(200);
    expect((preview.body.data as { ok: boolean }).ok).toBe(true);
  });

  it("路由全流程 owner：probe → recommend → apply → 查询 200 且返回结构正确", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const { router } = makeRouter(db);
    const probe = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/probe`, body: {}, isOwner: true });
    expect(probe.status).toBe(200);
    expect(probe.body.ok).toBe(true);
    const runId = (probe.body.data as { probeId: string }).probeId;
    const runs = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/probe-runs`, isOwner: false });
    expect(runs.status).toBe(200);
    expect((runs.body.data as { runs: unknown[] }).runs.length).toBe(1);
    const runOne = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/probe-runs/${runId}`, isOwner: false });
    expect(runOne.status).toBe(200);
    const rec = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/recommend`, body: { goal: "quality", idempotencyKey: "route-flow" }, isOwner: true });
    expect(rec.status).toBe(200);
    const plan = (rec.body.data as { plan: { planId: string } }).plan;
    const applied = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/${plan.planId}/apply`, body: {}, isOwner: true });
    expect(applied.status).toBe(200);
    expect((applied.body.data as { ok: boolean; code: string }).ok).toBe(true);
    expect((applied.body.data as { code: string }).code).toBe("APPLIED");
    const planOne = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/${plan.planId}`, isOwner: false });
    expect((planOne.body.data as { status: string }).status).toBe("applied");
    const plans = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/assist/plans`, isOwner: false });
    expect((plans.body.data as { plans: unknown[] }).plans.length).toBe(1);
    const models = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/models?enabled=true`, isOwner: false });
    expect(models.status).toBe(200);
    expect((models.body.data as { models: unknown[] }).models.length).toBeGreaterThan(0);
    const codes = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/error-codes`, isOwner: false });
    expect((codes.body.data as { codes: unknown[] }).codes.length).toBeGreaterThanOrEqual(8);
    const overview = await router({ method: "GET", path: RUNTIME_DETECT_PREFIX, isOwner: false });
    expect(overview.status).toBe(200);
  });

  it("路由返回 JSON 全文扫描不含 bind_root / project.root.bind / chmod 等工程术语", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const { router } = makeRouter(db);
    const responses = [
      await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/nodes`, isOwner: false }),
      await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/models`, isOwner: false }),
      await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/recommend`, body: { goal: "auto", targetBotId: "bot-1", idempotencyKey: "scan-1" }, isOwner: false }),
      await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/probe`, body: {}, isOwner: true }),
      await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/error-codes`, isOwner: false }),
    ];
    for (const response of responses) {
      expect(response.status).toBeLessThan(500);
      ensureNoForbidden(JSON.stringify(response.body));
    }
  });

  it("路由 404/400 兜底：未知路径、坏 limit、坏 scope、缺字段都有中文错误不回显英文异常", async () => {
    const db = openRuntimeDb();
    seedWorld(db);
    const { router } = makeRouter(db);
    const missing = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/nope`, isOwner: false });
    expect(missing.status).toBe(404);
    expect(missing.body.error?.message).toMatch(/\p{Script=Han}/u);
    const badLimit = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/probe-runs?limit=0`, isOwner: false });
    expect(badLimit.status).toBe(400);
    const badScope = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/probe`, body: { scope: "weird" }, isOwner: true });
    expect(badScope.status).toBe(400);
    const noNode = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/probe`, body: { scope: "single_node" }, isOwner: true });
    expect(noNode.status).toBe(400);
    const badRecommend = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/recommend`, body: null, isOwner: false });
    expect(badRecommend.status).toBe(400);
    const missingPlan = await router({ method: "GET", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/does-not-exist`, isOwner: false });
    expect(missingPlan.status).toBe(404);
    const missingApply = await router({ method: "POST", path: `${RUNTIME_DETECT_PREFIX}/assist/plans/does-not-exist/apply`, body: {}, isOwner: true });
    expect(missingApply.status).toBe(200);
    expect((missingApply.body.data as { ok: boolean }).ok).toBe(false);
  });
});
