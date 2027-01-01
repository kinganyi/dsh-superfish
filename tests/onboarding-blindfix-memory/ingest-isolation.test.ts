import { afterEach, describe, expect, it } from "vitest";
import { IngestService } from "../../src/app/onboarding/ingest-runner.ts";
import type { MemoryIntakeRunStatus } from "../../src/app/onboarding/memory-intake/index.ts";
import { createFixture, createIntakeService, runCleanups } from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const ARTICLE = [
  "# 装修总则",
  "",
  "装修前要先确定预算与工期，再谈风格和材料。预算要留出至少一成的机动空间。",
  "",
  "水电改造属于隐蔽工程，验收合格后才能封槽。",
  "",
].join("\n");

describe("N1 — baseline directory-ingest timer never claims onboarding mi_* runs", () => {
  it("leaves mi_ runs untouched in constructor recovery and rejects baseline state-changing entry points", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    // Ensure the onboarding schema/tables exist without starting any loop.
    createIntakeService(f, { autoStart: false }).dispose();
    const db = f.storage.controlDb;
    const ts = new Date().toISOString();
    const slices = JSON.stringify([{ sliceId: "sl_1", fileName: "a.md", state: "pending", attempts: 0, tokenCost: 123 }]);
    const insert = db.prepare(
      `INSERT INTO sf_ingest_runs (run_id, client_request_id, directory_name, directory_path, status, created_at, updated_at,
         total_files, skipped_count, pending_files, slices_json, used_tokens, max_tokens, notes_json, memory_json, privacy_json,
         import_batch_id, imported_docs_count, imported_memory_count, stage_label, processed_count, progress_percent)
       VALUES (?, NULL, ?, ?, ?, ?, ?, 1, 0, 1, ?, 0, 100000, '[]', '[]', '{}', NULL, 0, 0, ?, 0, 0)`,
    );
    insert.run("mi_iso_running", "dir_opaque_iso", f.root, "running", ts, ts, slices, "本地盘点完成，准备分类");
    insert.run("mi_iso_paused", "dir_opaque_iso", f.root, "paused", ts, ts, slices, "已暂停");
    insert.run("ing_iso_running", "dir_opaque_iso", f.root, "running", ts, ts, slices, "本地读取与脱敏");

    const baseline = new IngestService({ db, dataDir: f.dataDir, autoStart: true });
    try {
      await sleep(140);

      const miRow = db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get("mi_iso_running") as Record<string, unknown>;
      expect(miRow.status).toBe("running");
      expect(Number(miRow.processed_count)).toBe(0);
      expect(Number(miRow.used_tokens)).toBe(0);
      expect(miRow.stage_label).toBe("本地盘点完成，准备分类");
      const miSlices = JSON.parse(String(miRow.slices_json)) as Array<Record<string, unknown>>;
      expect(miSlices[0]).toMatchObject({ state: "pending", attempts: 0 });

      // The baseline ing_ run (same table, same 15ms scheduler) still advances normally.
      const ingRow = db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get("ing_iso_running") as Record<string, unknown>;
      expect(Number(ingRow.processed_count)).toBe(1);
      expect(Number(ingRow.used_tokens)).toBe(123);
      expect(ingRow.status).toBe("ready_for_confirm");
      const ingSlices = JSON.parse(String(ingRow.slices_json)) as Array<Record<string, unknown>>;
      expect(ingSlices[0]).toMatchObject({ state: "done", attempts: 1 });

      // Public baseline actions on a mi_ row fail explicitly without changing or scheduling it.
      expect(() => baseline.resume("mi_iso_paused")).toThrowError(expect.objectContaining({ code: "INGEST_RUN_FOREIGN", status: 409 }));
      await sleep(120);
      const pausedRow = db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get("mi_iso_paused") as Record<string, unknown>;
      expect(pausedRow.status).toBe("paused");
      expect(Number(pausedRow.processed_count)).toBe(0);
      expect(Number(pausedRow.used_tokens)).toBe(0);
      const pausedSlices = JSON.parse(String(pausedRow.slices_json)) as Array<Record<string, unknown>>;
      expect(pausedSlices[0]).toMatchObject({ state: "pending", attempts: 0 });
      const actor = { actor: "owner", onBehalfOf: "owner", recordedBy: "test", delegationRef: "test/ingest-isolation@v1" };
      expect(() => baseline.confirm("mi_iso_paused", [], [], actor)).toThrowError(expect.objectContaining({ code: "INGEST_RUN_FOREIGN" }));
      expect(() => baseline.rollback("mi_iso_paused", actor)).toThrowError(expect.objectContaining({ code: "INGEST_RUN_FOREIGN" }));
    } finally {
      baseline.dispose();
    }
  });

  it("MemoryIntakeService's own cursor still advances, pauses and resumes mi_ runs", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE, "b.md": `${ARTICLE}\n第二篇补充说明。\n` }, autoStart: false });
    const svc = createIntakeService(f, { autoStart: false });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: false, clientRequestId: "iso-own-1" });
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      const afterFirst = svc.getStatus(started.runId);
      expect(afterFirst.status).toBe("running");
      expect(afterFirst.progress.processed).toBe(1);
      expect(svc.pause(started.runId).status).toBe("paused");
      expect(svc.resume(started.runId).status).toBe("running");
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      const done = svc.getStatus(started.runId);
      expect(done.status).toBe("ready_for_confirm");
      expect(done.progress.processed).toBe(2);
      expect(done.counts.ready).toBe(2);
    } finally {
      svc.dispose();
    }
  });
});
