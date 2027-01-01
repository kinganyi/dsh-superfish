/**
 * W4 存储/备份红线修复 · A（私钥/凭据排除）+ B（sf_docs 源库哈希漂移）变异自证测试。
 *
 * 全部夹具都在本工作树 .tmp 下临时创建，绝不读写正式数据目录。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createW3StorageRouter, type W3StorageRouterRequest, type W3StorageRouterResponse } from "../src/host/routes/w3-storage-routes.ts";
import { collectBackupFiles, isBackupAsset } from "../src/app/storage/backup-orchestrator.ts";
import { inspectSnapshotFile } from "../src/storage/backup-restore-service.ts";
import { containsUnredactedCredential } from "../src/domain/redact.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const BASE = fileURLToPath(new URL("../.tmp/w4-storage-fix-ab/", import.meta.url));
const GRID = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" };
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

interface Env {
  root: string;
  dataDir: string;
  store: SqliteStorage;
  router: ReturnType<typeof createW3StorageRouter>;
}

const envs: Env[] = [];

function newEnv(): Env {
  mkdirSync(BASE, { recursive: true });
  const root = mkdtempSync(join(BASE, "ab-"));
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

function insertDoc(env: Env, docId: string, relPath: string, digest: string): void {
  const now = new Date().toISOString();
  env.store.controlDb.prepare(
    `INSERT INTO sf_docs (doc_id, project_id, scope_kind, scope_id, path, title, kind, sha256, status, created_at, updated_at)
     VALUES (?, NULL, 'system', 'global', ?, 'test doc', 'other', ?, 'active', ?, ?)`,
  ).run(docId, relPath, digest, now, now);
}

afterAll(() => {
  for (const env of envs) {
    try { env.store.close(); } catch { /* ignore */ }
    try { rmSync(env.root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  }
});

describe("A · 私钥/凭据文件安全排除（W4R-D5-02 / D5-03）", () => {
  it("A1 含 .pem 私钥 + 含凭据 pairing.json 的数据目录：整包备份成功，两类文件不进包且显式披露", async () => {
    const env = newEnv();
    mkdirSync(join(env.dataDir, "docs"), { recursive: true });
    writeFileSync(join(env.dataDir, "docs", "keep.md"), "# 正常文档\n");
    insertDoc(env, "doc-keep", "docs/keep.md", sha("# 正常文档\n"));

    const pemRel = "avatar/keys/answer-avk_11111111-1111-4111-8111-111111111111.pem";
    mkdirSync(join(env.dataDir, "avatar", "keys"), { recursive: true });
    writeFileSync(join(env.dataDir, pemRel), "FAKE-PRIVATE-KEY-FIXTURE-NOT-REAL");

    // 动态拼接假凭据样本：避免在测试源码里留下连续可疑 token 字面量。
    const fakeToken = ["ab", "cd", "ef", "12", "34", "56"].join("");
    const pairingText = JSON.stringify({ pairingToken: fakeToken, endpoint: "https://example.invalid" });
    expect(containsUnredactedCredential(pairingText)).toBe(true);
    mkdirSync(join(env.dataDir, "desktop-presence"), { recursive: true });
    writeFileSync(join(env.dataDir, "desktop-presence", "pairing.json"), pairingText);

    const res = await call(env, "POST", "/w3/storage/backup/run", { label: "exclusion" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(data.excludedPrivateCount).toBe(2);
    const warnings = data.warnings as string[];
    expect(warnings.some((w) => w.includes("已排除") && w.includes("2") && w.includes("私钥"))).toBe(true);

    const manifest = data.manifest as {
      files: Array<{ relPath: string; sha256: string }>;
      excludedPrivateAssets?: Array<{ relPath: string; reason: string }>;
    };
    expect(manifest.files.some((f) => f.relPath === pemRel)).toBe(false);
    expect(manifest.files.some((f) => f.relPath === "desktop-presence/pairing.json")).toBe(false);
    expect(manifest.excludedPrivateAssets).toEqual(expect.arrayContaining([
      { relPath: pemRel, reason: "private_key_excluded" },
      { relPath: "desktop-presence/pairing.json", reason: "credential_content_excluded" },
    ]));
    const manifestJson = JSON.stringify(manifest);
    expect(manifestJson.includes("FAKE-PRIVATE-KEY-FIXTURE-NOT-REAL")).toBe(false);
    expect(manifestJson.includes(fakeToken)).toBe(false);

    const backupDir = String(data.backupDir);
    expect(existsSync(join(backupDir, pemRel))).toBe(false);
    expect(existsSync(join(backupDir, "desktop-presence", "pairing.json"))).toBe(false);
    expect(existsSync(join(backupDir, "docs", "keep.md"))).toBe(true);
  });

  it("A2 旧 2 参调用保持兼容：collectBackupFiles 跳过私钥并返回其它文件；非法名仍非资产", () => {
    const env = newEnv();
    mkdirSync(join(env.dataDir, "docs"), { recursive: true });
    writeFileSync(join(env.dataDir, "docs", "ok.md"), "ok");
    mkdirSync(join(env.dataDir, "avatar"), { recursive: true });
    writeFileSync(join(env.dataDir, "avatar", "secret.pem"), "FAKE-PRIVATE-KEY-FIXTURE-NOT-REAL");
    const dest = join(env.root, "dest");
    mkdirSync(dest, { recursive: true });
    const files = collectBackupFiles(env.dataDir, dest);
    expect(files).toContain("docs/ok.md");
    expect(files.some((f) => f.endsWith(".pem"))).toBe(false);
    expect(isBackupAsset("docs/ok.md")).toBe(true);
    expect(isBackupAsset("docs/x.pem")).toBe(false);
    expect(isBackupAsset("docs/../escape.md")).toBe(false);
  });
});

describe("B · sf_docs 源库既有哈希漂移（W4R-D5-01）", () => {
  it("B1 源库 1 条 sf_docs 哈希与磁盘原文不一致：备份成功、恢复三判据 ok、warnings 明示 source drift", async () => {
    const env = newEnv();
    mkdirSync(join(env.dataDir, "docs"), { recursive: true });
    writeFileSync(join(env.dataDir, "docs", "x.md"), "磁盘上的新原文\n");
    // 源库里的旧哈希（历史改文件没同步 DB）：与磁盘真实 sha 不等。
    insertDoc(env, "doc-x", "docs/x.md", "a".repeat(64));

    const run = await call(env, "POST", "/w3/storage/backup/run", { label: "drift" });
    expect(run.status).toBe(200);
    const created = run.body.data as Record<string, unknown>;
    const manifest = created.manifest as { sourceReferenceDrift?: { documentPaths: string[] }; files: Array<{ relPath: string; sha256: string }> };
    expect(manifest.sourceReferenceDrift?.documentPaths).toEqual(["docs/x.md"]);
    expect(manifest.files.find((f) => f.relPath === "docs/x.md")?.sha256).toBe(sha("磁盘上的新原文\n"));
    expect((created.warnings as string[]).some((w) => w.includes("document_ref_source_drift:docs/x.md"))).toBe(true);

    const verify = await call(env, "POST", "/w3/storage/backup/verify", { backupId: String(created.backupId) });
    const verified = verify.body.data as { ok: boolean; warnings: string[] };
    expect(verified.ok).toBe(true);
    expect(verified.warnings.some((w) => w.includes("document_ref_source_drift:docs/x.md"))).toBe(true);

    const drill = await call(env, "POST", "/w3/storage/backup/restore-drill", { backupId: String(created.backupId) });
    const report = drill.body.data as { ok: boolean; criteria: Array<{ ok: boolean }>; warnings: string[] };
    expect(report.ok).toBe(true);
    expect(report.criteria.map((c) => c.ok)).toEqual([true, true, true]);
    expect(report.warnings.some((w) => w.includes("document_ref_source_drift:docs/x.md"))).toBe(true);
  });

  it("B2 对照：无漂移的正常备份，篡改归档 docs/x.md 1 个字节 → verify 与 drill 必须硬失败", async () => {
    const env = newEnv();
    mkdirSync(join(env.dataDir, "docs"), { recursive: true });
    writeFileSync(join(env.dataDir, "docs", "x.md"), "正常原文\n");
    insertDoc(env, "doc-x", "docs/x.md", sha("正常原文\n"));

    const run = await call(env, "POST", "/w3/storage/backup/run", {});
    const created = run.body.data as { backupId: string; backupDir: string };
    // 基线正常：verify ok
    const v0 = await call(env, "POST", "/w3/storage/backup/verify", { backupId: created.backupId });
    expect((v0.body.data as { ok: boolean }).ok).toBe(true);

    const docFile = join(created.backupDir, "docs", "x.md");
    const bytes = readFileSync(docFile);
    bytes[0] = bytes[0]! ^ 0xff;
    writeFileSync(docFile, bytes);

    const v1 = await call(env, "POST", "/w3/storage/backup/verify", { backupId: created.backupId });
    const d1 = v1.body.data as { ok: boolean; mismatches: string[] };
    expect(d1.ok).toBe(false);
    expect(d1.mismatches.some((m) => m.startsWith("sha256_mismatch"))).toBe(true);

    const drill = await call(env, "POST", "/w3/storage/backup/restore-drill", { backupId: created.backupId });
    const report = drill.body.data as { ok: boolean; criteria: Array<{ criterion: number; ok: boolean }> };
    expect(report.ok).toBe(false);
    expect(report.criteria[0]!.ok).toBe(false);
  });

  it("B3 对照：sourceReferenceDrift 未列的新不一致（改恢复库 sf_docs.sha256）→ document_ref_mismatch 硬失败", async () => {
    const env = newEnv();
    mkdirSync(join(env.dataDir, "docs"), { recursive: true });
    writeFileSync(join(env.dataDir, "docs", "x.md"), "正常原文\n");
    insertDoc(env, "doc-x", "docs/x.md", sha("正常原文\n"));
    const run = await call(env, "POST", "/w3/storage/backup/run", {});
    const created = run.body.data as { backupId: string; backupDir: string; manifest: Record<string, unknown> };

    // 篡改归档 control.sqlite 的 sf_docs.sha256 为另一个值，并重新封口物理哈希（模拟未被清单覆盖的新不一致）。
    const db = openSqlite(join(created.backupDir, "control.sqlite"));
    try {
      db.prepare("UPDATE sf_docs SET sha256 = ? WHERE doc_id = ?").run("b".repeat(64), "doc-x");
      db.exec("PRAGMA journal_mode=DELETE;");
    } finally {
      db.close();
    }
    const inspected = inspectSnapshotFile(join(created.backupDir, "control.sqlite"));
    const manifestPath = join(created.backupDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      files: Array<Record<string, unknown>>;
      databases: { control: { rowCounts: Record<string, number> } };
    };
    const entry = manifest.files.find((f) => f.kind === "control")!;
    Object.assign(entry, { sizeBytes: inspected.sizeBytes, size: inspected.sizeBytes, sha256: inspected.sha256, tableCounts: inspected.tableCounts });
    manifest.databases.control.rowCounts = inspected.tableCounts;
    writeFileSync(manifestPath, JSON.stringify(manifest));

    const v = await call(env, "POST", "/w3/storage/backup/verify", { backupId: created.backupId });
    const data = v.body.data as { ok: boolean; mismatches: string[] };
    expect(data.ok).toBe(false);
    expect(data.mismatches.some((m) => m.includes("document_ref_mismatch"))).toBe(true);
  });
});
