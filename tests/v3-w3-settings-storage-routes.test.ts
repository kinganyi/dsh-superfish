/**
 * W3 设置与备份中心 · 后端主链测试
 *
 * 覆盖：三判据真备份（BackupOrchestrator）→ 备份列表 → 隔离恢复演练（RestoreVerification）
 * 的正常基线全绿，以及三种单点变异必红（文件字节 / 事件链 / 业务回读）。
 * 所有库与备份目录都在本工作树 .tmp/w3-settings-test 下临时创建，测试后清理。
 */
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createW3StorageRouter, tryHandleW3StorageRoutes, type W3StorageRouterRequest, type W3StorageRouterResponse } from "../src/host/routes/w3-storage-routes.ts";
import { inspectSnapshotFile } from "../src/storage/backup-restore-service.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const BASE = fileURLToPath(new URL("../.tmp/w3-settings-test/", import.meta.url));
const GRID = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

let root = "";
let dataDir = "";
let store: SqliteStorage;
let router: ReturnType<typeof createW3StorageRouter>;

function call(method: string, path: string, body: Record<string, unknown> = {}, isOwner = true): Promise<W3StorageRouterResponse> {
  const req: W3StorageRouterRequest = { method, path, query: new URLSearchParams(), body, isOwner, grid: GRID };
  return router(req);
}

function query(path: string): Promise<W3StorageRouterResponse> {
  return router({ method: "GET", path, query: new URLSearchParams(), body: {}, isOwner: true, grid: GRID });
}

function dataOf(res: W3StorageRouterResponse): Record<string, unknown> {
  expect(res.body.ok).toBe(true);
  return res.body.data as Record<string, unknown>;
}

function copyBackup(sourceId: string, newId: string): string {
  const from = join(dataDir, "backups", sourceId);
  const to = join(dataDir, "backups", newId);
  cpSync(from, to, { recursive: true });
  return to;
}

/** Reseal the manifest physical metadata after editing a copied database file. */
function reseal(backupDir: string, kind: "control" | "memory" | "corpus"): void {
  const file = join(backupDir, `${kind}.sqlite`);
  const manifestPath = join(backupDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    files: Array<Record<string, unknown>>;
    databases: Record<string, { rowCounts: Record<string, number> }>;
  };
  const inspected = inspectSnapshotFile(file);
  expect(inspected.integrityOk).toBe(true);
  expect(inspected.foreignKeyViolations).toBe(0);
  Object.assign(manifest.files.find((f) => f.kind === kind)!, {
    sizeBytes: inspected.sizeBytes,
    size: inspected.sizeBytes,
    sha256: inspected.sha256,
    tableCounts: inspected.tableCounts,
  });
  manifest.databases[kind]!.rowCounts = inspected.tableCounts;
  writeFileSync(manifestPath, JSON.stringify(manifest));
}

beforeAll(async () => {
  mkdirSync(BASE, { recursive: true });
  root = mkdtempSync(join(BASE, "w3s-"));
  dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  store = SqliteStorage.open({ dataDir, memoryAccessRetention: false });
  const subject = { kind: "project", id: "p-w3" };
  for (let n = 1; n <= 3; n += 1) {
    store.appendEvent({
      type: "w3.settings.test",
      actor: { kind: "human", id: "owner" },
      subject,
      refs: [subject],
      payload: { n },
      traceId: `trace-${n}`,
    });
  }
  mkdirSync(join(dataDir, "docs"), { recursive: true });
  writeFileSync(join(dataDir, "docs", "w3-note.md"), "# 设置与备份中心\n");
  router = createW3StorageRouter({
    controlDb: store.controlDb,
    dataDir,
    listToolSchemas: () => [
      { name: "demo_reader", title: "演示读取器", description: "读取演示资料", readOnly: true },
      { name: "demo_writer", title: "演示写入器", description: "写入演示资料" },
      { name: "demo_danger", title: "演示外部执行", description: "外部执行能力", riskLevel: "L2" },
    ],
  });
});

afterAll(() => {
  try { store?.close(); } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
});

describe("W3 设置与备份中心 · 三判据真备份主链", () => {
  it("正常基线：真备份 → 列表校验 → 隔离恢复演练三判据全绿 → 演练有记录", async () => {
    const overview = await query("/w3/storage/overview");
    const info = dataOf(overview);
    expect(info.storageRoot).toBe(dataDir);
    expect(info.backupRoot).toBe(join(dataDir, "backups"));
    expect((info.usage as { entries: Array<{ key: string; bytes: number }> }).entries.find((e) => e.key === "control")!.bytes)
      .toBeGreaterThan(0);

    const run = await call("POST", "/w3/storage/backup/run", { label: "w3-基线" });
    const created = dataOf(run);
    expect(created.ok).toBe(true);
    const backupId = String(created.backupId);
    expect(backupId).toMatch(/^bk-\d{8}-\d{6}-[a-f0-9]{10}$/);
    expect(String(created.backupDir)).toBe(join(dataDir, "backups", backupId));
    expect(Number(created.fileCount)).toBeGreaterThanOrEqual(3);
    expect((created.databaseSizes as Record<string, number>).control).toBeGreaterThan(0);
    expect(Number.isFinite(Number(created.durationMs))).toBe(true);
    const manifest = created.manifest as { files: Array<{ relPath: string; sha256: string; sizeBytes: number }> };
    expect(manifest.files.length).toBeGreaterThanOrEqual(4); // 3 db + docs
    for (const file of manifest.files) {
      const bytes = readFileSync(join(dataDir, "backups", backupId, file.relPath));
      expect(file.sha256).toBe(sha(bytes));
      expect(file.sizeBytes).toBe(bytes.length);
    }
    // 默认备份目录在 <dataDir>/backups，不会把 backups 本身收进快照（不递归自包含）。
    expect(manifest.files.some((f) => f.relPath.startsWith("backups"))).toBe(false);

    const list = dataOf(await query("/w3/storage/backup/list?verify=1"));
    expect(list.count).toBe(1);
    const row = (list.backups as Array<Record<string, unknown>>)[0]!;
    expect(row.backupId).toBe(backupId);
    expect(row.verified).toBe(true);
    expect(row.mismatches).toEqual([]);

    const drill = await call("POST", "/w3/storage/backup/restore-drill", { backupId });
    const report = dataOf(drill);
    expect(report.ok).toBe(true);
    expect(report.replayed).toBe(true);
    const criteria = report.criteria as Array<{ criterion: number; label: string; ok: boolean; status: string }>;
    expect(criteria.map((c) => [c.criterion, c.ok, c.status])).toEqual([
      [1, true, "pass"], [2, true, "pass"], [3, true, "pass"],
    ]);
    expect(criteria[0]!.label).toBe("文件与哈希完整核对");
    expect(criteria[1]!.label).toBe("事件哈希链完整性");
    expect(criteria[2]!.label).toBe("核心业务回读冒烟");

    const drills = dataOf(await query("/w3/storage/backup/drills"));
    expect((drills.records as Array<Record<string, unknown>>).length).toBeGreaterThanOrEqual(1);
    expect((drills.records as Array<Record<string, unknown>>)[0]!.ok).toBe(true);
  });

  it("owner 门禁、自定义目标目录不得位于数据目录内部；默认不写源库目录", async () => {
    const denied = await call("POST", "/w3/storage/backup/run", {}, false);
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe("OWNER_REQUIRED");

    const badDest = await call("POST", "/w3/storage/backup/run", { destDir: join(dataDir, "inside-nested") });
    expect(badDest.status).toBe(400);
    expect(badDest.body.error?.code).toBe("INVALID_DEST_DIR");

    const noBackup = await call("POST", "/w3/storage/backup/restore-drill", { backupId: "bk-20260101-000000-0000000000" });
    expect(noBackup.status).toBe(404);
    expect(noBackup.body.error?.code).toBe("BACKUP_NOT_FOUND");
  });

  it("变异①：篡改备份中 SQLite 文件一个字节 → 判据① 文件/哈希核验必红，ok:false", async () => {
    const list = dataOf(await query("/w3/storage/backup/list"));
    const latest = (list.backups as Array<Record<string, unknown>>)[0]!.backupId as string;
    const copyId = "bk-20260101-000001-aaaaaaaaaa";
    const copyDir = copyBackup(latest, copyId);
    const corpus = join(copyDir, "corpus.sqlite");
    const bytes = readFileSync(corpus);
    bytes[bytes.length - 1] ^= 1;
    writeFileSync(corpus, bytes);

    const res = await call("POST", "/w3/storage/backup/restore-drill", { backupId: copyId });
    expect(res.status).toBe(200);
    const report = res.body.data as { ok: boolean; criteria: Array<{ criterion: number; ok: boolean; detailZh: string }> };
    expect(report.ok).toBe(false);
    expect(report.criteria[0]!.ok).toBe(false);
    expect(report.criteria[0]!.detailZh).toContain("sha256_mismatch");
  });

  it("变异②：删掉 sf_events 一条并重新封口物理哈希 → 判据② 事件链核验必红", async () => {
    const list = dataOf(await query("/w3/storage/backup/list"));
    const latest = (list.backups as Array<Record<string, unknown>>)[0]!.backupId as string;
    const copyId = "bk-20260101-000002-bbbbbbbbbb";
    const copyDir = copyBackup(latest, copyId);
    const file = join(copyDir, "control.sqlite");
    const db = openSqlite(file);
    try {
      const trigger = (db.prepare("SELECT sql FROM sqlite_master WHERE name='trg_sf_events_no_delete'").get() as { sql: string }).sql;
      db.exec(`DROP TRIGGER trg_sf_events_no_delete; DELETE FROM sf_event_refs WHERE event_seq=2;
        DELETE FROM sf_events WHERE seq=2; ${trigger}; PRAGMA journal_mode=DELETE;`);
    } finally {
      db.close();
    }
    reseal(copyDir, "control");

    const res = await call("POST", "/w3/storage/backup/restore-drill", { backupId: copyId });
    const report = res.body.data as { ok: boolean; criteria: Array<{ criterion: number; ok: boolean; detailZh: string }> };
    expect(report.ok).toBe(false);
    expect(report.criteria[0]!.ok).toBe(true);
    expect(report.criteria[1]!.ok).toBe(false);
    expect(report.criteria[1]!.detailZh).toContain("firstBrokenSeq");
    expect(report.criteria[2]!.ok).toBe(false);
  });

  it("变异③：改坏恢复库关键业务表 → 判据③ 核心业务回读冒烟必红，整体 ok:false", async () => {
    const list = dataOf(await query("/w3/storage/backup/list"));
    const latest = (list.backups as Array<Record<string, unknown>>)[0]!.backupId as string;
    const copyId = "bk-20260101-000003-cccccccccc";
    const copyDir = copyBackup(latest, copyId);
    const memFile = join(copyDir, "memory.sqlite");
    const db = openSqlite(memFile);
    try {
      db.exec("ALTER TABLE mem_utility RENAME COLUMN uses TO legacy_uses; PRAGMA journal_mode=DELETE;");
    } finally {
      db.close();
    }
    reseal(copyDir, "memory");

    const res = await call("POST", "/w3/storage/backup/restore-drill", { backupId: copyId });
    const report = res.body.data as { ok: boolean; criteria: Array<{ criterion: number; ok: boolean; detailZh: string }>; replayed: boolean };
    expect(report.ok).toBe(false);
    expect(report.criteria[0]!.ok).toBe(true);
    expect(report.criteria[1]!.ok).toBe(true);
    expect(report.criteria[2]!.ok).toBe(false);
    expect(report.criteria[2]!.detailZh).toContain("smoke_failed:business");
  });
});

describe("W3 设置与备份中心 · 全能力三层开关 / K9 / 空间占用", () => {
  it("三层视图按 riskLevel 过滤，L0 开关、批量、L1/L2 策略均走真实 sf_capability_catalog 数据", async () => {
    const layers0 = dataOf(await query("/w3/storage/capabilities/layers")) as {
      counts: Record<string, number>;
      layers: Record<string, { items: Array<Record<string, unknown>> }>;
    };
    expect(layers0.counts.L0).toBe(1);
    expect(layers0.counts.L1).toBe(1);
    expect(layers0.counts.L2).toBe(1);
    expect(layers0.layers.L0!.items[0]!.capabilityId).toBe("host_tool:demo_reader");
    expect(layers0.layers.L0!.items[0]!.enabled).toBe(true);

    const off = dataOf(await call("POST", "/w3/storage/capabilities/toggle", { capabilityId: "host_tool:demo_reader", enabled: false }));
    expect(off.enabled).toBe(false);
    const layers1 = dataOf(await query("/w3/storage/capabilities/layers")) as { layers: Record<string, { items: Array<Record<string, unknown>> }> };
    expect(layers1.layers.L0!.items[0]!.enabled).toBe(false);

    const batch = dataOf(await call("POST", "/w3/storage/capabilities/batch-toggle", { capabilityIds: ["host_tool:demo_reader"], enabled: true }));
    expect(batch.updated).toBe(1);

    const rule = dataOf(await call("POST", "/w3/storage/capabilities/policy-rule", {
      capabilityId: "host_tool:demo_writer", effect: "require_approval", priority: 50, requireTicket: true,
    }));
    expect(rule.saved).toBe(true);
    const layers2 = dataOf(await query("/w3/storage/capabilities/layers")) as { layers: Record<string, { items: Array<Record<string, unknown>> }>; rules: Array<Record<string, unknown>> };
    expect(layers2.layers.L1!.items[0]!.activeEffect).toBe("require_approval");
    expect(layers2.rules.length).toBeGreaterThanOrEqual(1);

    const bad = await call("POST", "/w3/storage/capabilities/policy-rule", { capabilityId: "host_tool:demo_writer", effect: "nope" });
    expect(bad.status).toBe(400);

    const unauthorized = await call("POST", "/w3/storage/capabilities/toggle", { capabilityId: "host_tool:demo_reader", enabled: false }, false);
    expect(unauthorized.status).toBe(403);
  });

  it("K9：state 只读不触发探测；probe 真实落 probe-runs；environment 探测返回真实版本或未检测到", async () => {
    const state0 = dataOf(await query("/w3/storage/runtime/state"));
    expect(state0.nodes).toEqual([]);
    expect(state0.environment).toBeNull();

    const probe = await call("POST", "/w3/storage/runtime/probe", { scope: "all" });
    const run = dataOf(probe);
    expect(typeof run.probeId).toBe("string");
    expect(["completed", "partial", "failed"]).toContain(String(run.status));
    const state1 = dataOf(await query("/w3/storage/runtime/state"));
    expect((state1.nodes as unknown[]).length).toBe(1);
    expect((state1.probeRuns as unknown[]).length).toBeGreaterThanOrEqual(1);

    const env = dataOf(await call("POST", "/w3/storage/runtime/environment/probe"));
    const items = env.items as Array<{ id: string; available: boolean; version: string | null; detail: string }>;
    const node = items.find((i) => i.id === "node")!;
    expect(node.available).toBe(true);
    expect(node.version).toBe(process.version);
    for (const item of items) {
      if (item.available) expect(item.version === null || item.version.length > 0).toBe(true);
      else if (item.path === null) expect(item.detail).toBe("未检测到");
      else expect(item.detail.length).toBeGreaterThan(0);
    }
    const state2 = dataOf(await query("/w3/storage/runtime/state"));
    expect(state2.environment).not.toBeNull();
  });

  it("空间占用清单返回真实字节，并带广度/深度上限标记", async () => {
    const usage = dataOf(await query("/w3/storage/overview")) as {
      usage: { entries: Array<{ key: string; exists: boolean; bytes: number }>; totalBytes: number; limits: { maxEntries: number; maxDepth: number } };
      externalRoots: unknown[];
    };
    const byKey = Object.fromEntries(usage.usage.entries.map((e) => [e.key, e]));
    expect(byKey.control!.bytes).toBeGreaterThan(0);
    expect(byKey.docs!.bytes).toBeGreaterThan(0);
    expect(byKey.backups!.bytes).toBeGreaterThan(0);
    expect(usage.usage.totalBytes).toBeGreaterThan(0);
    expect(usage.usage.limits.maxEntries).toBeGreaterThan(0);
    expect(usage.usage.limits.maxDepth).toBeGreaterThan(0);
    expect(Array.isArray(usage.externalRoots)).toBe(true);
  });

  it("RouteContext 适配器：非 /w3/storage 前缀返回 false 不吞相邻路由；前缀内走 requireOwner 门禁", async () => {
    let sent: { status: number; ok: boolean } | null = null;
    const base = {
      subpath: "/settings/overview",
      method: "GET",
      sp: new URLSearchParams(),
      isOwner: true,
      requireOwner: () => true,
      readJsonBodyOrReply: async () => ({ body: {}, rawText: "" }),
      actorFromBody: () => "owner",
      panelAttribution: () => ({ attribution: { actorId: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } }),
      sendJson: (status: number, okFlag: boolean) => { sent = { status, ok: okFlag }; },
      deps: { controlDb: store.controlDb, dataDir, ctx: {}, engine: { listExecutors: () => ({ ok: true, data: [] }) } },
    };
    expect(await tryHandleW3StorageRoutes(base as never)).toBe(false);
    expect(sent).toBeNull();

    let ownerChecked = 0;
    const denied = {
      ...base,
      subpath: "/w3/storage/overview",
      isOwner: false,
      requireOwner: () => { ownerChecked += 1; return false; },
    };
    expect(await tryHandleW3StorageRoutes(denied as never)).toBe(true);
    expect(ownerChecked).toBe(1);
    expect(sent).toBeNull();

    const allowed = { ...base, subpath: "/w3/storage/overview" };
    expect(await tryHandleW3StorageRoutes(allowed as never)).toBe(true);
    expect(sent?.status).toBe(200);
    expect(sent?.ok).toBe(true);
  });
});
