// @vitest-environment node
/**
 * G3 O4/O5: lossless owner edit drafts (BOM/CRLF/indent/trailing whitespace/phone masking)
 * and the byte-hash baseline that survives rollback version-number reuse.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { N1KnowledgeService } from "../src/app/knowledge/n1-knowledge-service.ts";
import type { VersionedFileStore } from "../src/storage/versioned-file-store.ts";

let root: string, storage: SqliteStorage, engine: SuperfishEngine, service: N1KnowledgeService, disk: VersionedFileStore;

afterEach(() => {
  try { storage?.close(); } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
});

function makeWorld() {
  root = mkdtempSync(join(tmpdir(), "sf-rem-edit-"));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb);
  disk = (storage as unknown as { m3: { vaultFiles: VersionedFileStore } }).m3.vaultFiles;
  return { storage, engine, service };
}

it("O4：本人编辑底稿保留 BOM/CRLF/首行缩进/末尾空白与手机号原文，查阅副本仍脱敏", async () => {
  makeWorld();
  const made = await service.createKnowledgeDoc({ title: "脱敏样稿", relPath: "sec/脱敏样稿.md", bodyMarkdown: "占位" });
  const docId = made.id.slice(4);
  const exact = "\uFEFF---\r\ntitle: 脱敏样稿\r\n---\r\n  首行缩进\r\n\r\n电话：13800000000\r\n\r\n末尾空白   \r\n\r\n";
  disk.write("sec/脱敏样稿.md", Buffer.from(exact, "utf8"));

  const detail = await service.getReaderItem(made.id);
  expect(detail.bodyMarkdown).toContain("138****0000");
  expect(detail.bodyMarkdown).not.toContain("13800000000");
  expect(detail.editBodyMarkdown).toBe("  首行缩进\n\n电话：13800000000\n\n末尾空白   \n\n");
  // The first read notices the raw disk bytes and records the external version change.
  expect(detail.version).toBe(2);

  // 列表与筛选分支绝不带原文底稿。
  const listed = await service.listReaderItems({ side: "knowledge" });
  expect(listed.some(x => "editBodyMarkdown" in x)).toBe(false);
  const filtered = await service.listReaderItems({ side: "knowledge", category: "vault" });
  expect(filtered.some(x => "editBodyMarkdown" in x)).toBe(false);

  // 用脱敏后的查阅文本写回应被拒绝，并提示重新打开原文底稿。
  await expect(service.updateReaderDocument(made.id, detail.bodyMarkdown, { version: detail.version, sha256: detail.sha256 }))
    .rejects.toMatchObject({ status: 409, code: "MASKED_DOCUMENT_BODY" });
  expect(disk.readText("sec/脱敏样稿.md")).toContain("13800000000");

  // 用无损底稿只改一处：BOM、CRLF、缩进、末尾空白、手机号均原样保留。
  const nextDraft = detail.editBodyMarkdown!.replace("首行缩进", "首行缩进改");
  const updated = await service.updateReaderDocument(made.id, nextDraft, { version: detail.version, sha256: detail.sha256 });
  expect(updated.version).toBe(detail.version! + 1);
  expect(updated.editBodyMarkdown).toBe(nextDraft);
  expect(updated.bodyMarkdown).toContain("138****0000");
  const after = disk.readBuffer("sec/脱敏样稿.md")!.toString("utf8");
  expect(after).toBe(exact.replace("首行缩进", "首行缩进改"));
  expect(after.startsWith("\uFEFF---\r\n")).toBe(true);
});

it("O5：回滚复用同号 v2 后，旧基线 sha256 与仅版本号都 409，新内容保留", async () => {
  makeWorld();
  const made = await service.createKnowledgeDoc({ title: "回滚样稿", relPath: "sec/回滚样稿.md", bodyMarkdown: "原稿" });
  const docId = made.id.slice(4);
  const ingested = storage.ingestVaultBatch({ files: [{ relPath: "sec/回滚样稿.md", content: "导入后的 v2 内容" }],
    actorId: "owner", sourceLabel: "验证", sourceKind: "markdown" });
  const v2 = await service.getReaderItem(made.id);
  expect(v2.version).toBe(2);
  const oldBase = { version: v2.version!, sha256: v2.sha256! };

  expect(engine.rollbackImportBatch(ingested.batchId, "撤销", "owner").ok).toBe(true);
  const back = await service.getReaderItem(made.id);
  expect(back.version).toBe(1);
  expect(back.bodyMarkdown).toBe("原稿");

  const fresh = await service.updateReaderDocument(made.id, "新的 v2 内容", { version: back.version, sha256: back.sha256 });
  expect(fresh.version).toBe(2);

  // 旧请求带旧 v2 的 sha256：同号不同内容 → 409，保留新内容。
  await expect(service.updateReaderDocument(made.id, "旧稿覆盖", oldBase))
    .rejects.toMatchObject({ status: 409, code: "VAULT_CONFLICT" });
  // 仅带版本号（无 sha256）不再被当前 sha 补齐 → 409。
  await expect(service.updateReaderDocument(made.id, "旧稿覆盖", { version: 2 }))
    .rejects.toMatchObject({ status: 409, code: "VAULT_CONFLICT" });
  expect((await service.getReaderItem(made.id)).bodyMarkdown).toBe("新的 v2 内容");
});
