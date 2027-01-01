import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryIntakeRunStatus } from "../../src/app/onboarding/memory-intake/index.ts";
import { sanitizePublicErrorMessage } from "../../src/app/onboarding/memory-intake/index.ts";
import {
  callRoute,
  createFixture,
  createIntakeService,
  dataOf,
  errorCodeOf,
  runCleanups,
  startRun,
  waitStatus,
} from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const ARTICLE = [
  "# 装修总则",
  "",
  "装修前要先确定预算与工期，再谈风格和材料。预算要留出至少一成的机动空间，避免中途增项失控。",
  "",
  "水电改造属于隐蔽工程，验收合格后才能封槽。每一处插座和开关的位置都要在施工图上确认清楚。",
  "",
].join("\n");

const ARTICLE_B = `${ARTICLE}\n第二篇补充：木工阶段要提前确认柜体尺寸与五金清单。\n`;

const ACTOR = {
  actor: "owner",
  onBehalfOf: "human:owner",
  recordedBy: "panel:http",
  delegationRef: "owner_panel:memory_intake_rollback",
};

function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) allStrings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) allStrings(v, out);
  return out;
}

function expectNoLeak(body: unknown, secrets: readonly string[]): void {
  const text = allStrings(body).join("\n");
  const rawJson = JSON.stringify(body);
  for (const secret of secrets) {
    if (!secret) continue;
    expect(text).not.toContain(secret);
    // Escaped JSON form as well (Windows backslashes are doubled in JSON text).
    expect(rawJson).not.toContain(JSON.stringify(secret).slice(1, -1));
  }
}

describe("P2-7 raw path rejection on every endpoint + truthful header", () => {
  it("rejects raw-path query on GET and POST and raw-path keys even with empty/null values, without breaking normal calls", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const started = await startRun(f, { allowAiAnalysis: false, clientRequestId: "raw-normal-1" });
    expect(started.status).toBe(200);
    const runId = dataOf<MemoryIntakeRunStatus>(started).runId;
    const rowCount = () => Number((f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_ingest_runs WHERE run_id LIKE 'mi_%'").get() as { n?: unknown }).n ?? 0);
    const rowsBefore = rowCount();

    // GET with a raw path query on a normal status URL -> 400 before dispatch.
    const getRaw = await callRoute(f, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}&path=${encodeURIComponent("C:\\secret\\x")}`);
    expect(getRaw.status).toBe(400);
    expect(errorCodeOf(getRaw)).toBe("RAW_PATH_NOT_ACCEPTED");
    const latestRaw = await callRoute(f, "GET", "/onboarding/phase1/memory/runs/latest?directoryPath=abc");
    expect(latestRaw.status).toBe(400);
    expect(errorCodeOf(latestRaw)).toBe("RAW_PATH_NOT_ACCEPTED");

    // POST with a raw path query (valid body) -> 400 and no side effect.
    const postRawQuery = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/start?directoryPath=C%3A%5Cx", {
      directoryName: f.handle,
      allowAiAnalysis: false,
      clientRequestId: "raw-query-1",
    });
    expect(postRawQuery.status).toBe(400);
    expect(errorCodeOf(postRawQuery)).toBe("RAW_PATH_NOT_ACCEPTED");
    expect(rowCount()).toBe(rowsBefore);

    // Raw-path body keys are rejected by key presence alone, including "" and null.
    for (const body of [
      { directoryName: f.handle, path: "" },
      { directoryName: f.handle, directoryPath: null },
    ]) {
      const res = await callRoute(f, "POST", "/onboarding/phase1/memory/preview", body);
      expect(res.status).toBe(400);
      expect(errorCodeOf(res)).toBe("RAW_PATH_NOT_ACCEPTED");
    }
    const pickNullPath = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", { path: null });
    expect(pickNullPath.status).toBe(400);
    expect(errorCodeOf(pickNullPath)).toBe("RAW_PATH_NOT_ACCEPTED");
    const startEmptyPath = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle, allowAiAnalysis: false, path: "",
    });
    expect(startEmptyPath.status).toBe(400);
    expect(errorCodeOf(startEmptyPath)).toBe("RAW_PATH_NOT_ACCEPTED");

    // Normal calls are unaffected: `?runId=` stays valid and `{directoryName:handle}` works.
    const normalGet = await callRoute(f, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`);
    expect(normalGet.status).toBe(200);
    const normalPreview = await callRoute(f, "POST", "/onboarding/phase1/memory/preview", { directoryName: f.handle });
    expect(normalPreview.status).toBe(200);
    const normalStart = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle, allowAiAnalysis: false, clientRequestId: "raw-normal-2",
    });
    expect(normalStart.status).toBe(200);
    expect(rowCount()).toBe(rowsBefore + 1);
  });
});

describe("P1-8 public error sanitization — local absolute paths never reach HTTP responses", () => {
  it("strips Windows/UNC/POSIX paths, stack frames and temp hex tokens while keeping the safe error code", () => {
    const root = "X:\\fixtures\\onboard-p1-fix-mem\\.tmp\\sandbox\\记忆资料";
    const raw = `EPERM: operation not permitted, open '${root}\\导入记忆\\test.md.tmp.1234' at Object.<anonymous> (${root}\\lib\\x.ts:10:5)`;
    const safe = sanitizePublicErrorMessage(raw, "处理失败");
    expect(safe).not.toContain("X:\\");
    expect(safe).not.toContain(root);
    expect(safe).not.toContain("test.md.tmp");
    expect(safe).toContain("EPERM");

    const unc = sanitizePublicErrorMessage("EBUSY: resource busy, unlink '\\\\fileserver\\share\\folder\\x.txt'", "处理失败");
    expect(unc).not.toContain("fileserver");
    expect(unc).toContain("EBUSY");

    const posix = sanitizePublicErrorMessage("ENAMETOOLONG: open '/home/owner/project/secret.md' failed", "处理失败");
    expect(posix).not.toContain("/home/owner");
    expect(posix).toContain("ENAMETOOLONG");

    const quotedPosix = sanitizePublicErrorMessage('EROFS: read-only file system, unlink "/var/tmp/a/b/c.md"', "处理失败");
    expect(quotedPosix).not.toContain("/var/tmp");
    expect(quotedPosix).toContain("EROFS");

    expect(sanitizePublicErrorMessage("", "写入失败")).toBe("写入失败");
    expect(sanitizePublicErrorMessage("   ", "写入失败")).toBe("写入失败");
    expect(sanitizePublicErrorMessage(root, "写入失败")).toBe("写入失败");
    expect(sanitizePublicErrorMessage("写入知识库失败：权限不足", "处理失败")).toBe("写入知识库失败：权限不足");
  });

  it("sanitizes ingestVaultBatch EPERM path errors in confirm / status responses", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: true });
    const runId = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "leak-1" })).runId;
    await waitStatus(f, runId, ["ready_for_confirm"]);
    const leakedPath = `${f.root}\\导入记忆\\test.md.tmp.zz9876`;
    const rawMessage = `EPERM: operation not permitted, open '${leakedPath}'`;
    const spy = vi.spyOn(f.engine, "ingestVaultBatch").mockReturnValue({ ok: false, code: "VAULT_INGEST_FAILED", message: rawMessage } as never);
    try {
      const confirmed = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
      expect(confirmed.status).toBe(200);
      expect(confirmed.text).not.toContain(f.root);
      expect(confirmed.text).not.toContain(f.dataDir);
      expectNoLeak(confirmed.body, [f.root, f.dir, f.dataDir, "zz9876"]);
      const st = dataOf<MemoryIntakeRunStatus>(confirmed);
      expect(st.status).toBe("ready_for_confirm");
      const item = st.items[0]!;
      expect(item.outcome).toBe("failed");
      expect(String(item.commitError)).toContain("写入知识库失败");
      expect(String(item.commitError)).toContain("EPERM");
      const statusRes = await callRoute(f, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`);
      expect(statusRes.status).toBe(200);
      expectNoLeak(statusRes.body, [f.root, f.dir, f.dataDir, "zz9876"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("sanitizes writeMemory EPERM/ENAMETOOLONG errors in memoryError responses", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: true });
    const runId = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "leak-2" })).runId;
    await waitStatus(f, runId, ["ready_for_confirm"]);
    const rawMessage = `ENAMETOOLONG: name too long, open '${f.root}\\导入记忆\\test.md.tmp.zzqwerty42'`;
    const spy = vi.spyOn(f.engine, "writeMemory").mockReturnValue({ ok: false, code: "MEMORY_WRITE_FAILED", message: rawMessage } as never);
    try {
      const confirmed = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
      expect(confirmed.status).toBe(200);
      expectNoLeak(confirmed.body, [f.root, f.dir, f.dataDir, "zzqwerty42"]);
      const st = dataOf<MemoryIntakeRunStatus>(confirmed);
      const item = st.items[0]!;
      expect(item.memoryEntryId).toBeUndefined();
      expect(String(item.memoryError)).toContain("ENAMETOOLONG");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("P2-8/P2-9 rollback — real failure reasons, detailed stageLabel and retryable partial rollback", () => {
  it("reports trash/file failure honestly (not as version change), keeps details in errors/slice, and stays retryable", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE, "b.md": ARTICLE_B }, model: null });
    const svc = createIntakeService(f, { autoStart: false, modelPort: null });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: false, clientRequestId: "rb-1" });
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      const done = await svc.confirm(started.runId, ACTOR);
      expect(done.status).toBe("completed");
      expect(done.counts.added).toBe(2);
      const docA = done.items.find((i) => i.relPath === "a.md")!.docId!;
      const docB = done.items.find((i) => i.relPath === "b.md")!.docId!;

      const originalTrash = f.engine.trashVaultDoc.bind(f.engine);
      let failA = true;
      const rawFailure = `EPERM: operation not permitted, rename '${f.root}\\导入记忆\\a.md.tmp.zzhexrime' -> '${f.root}\\.superfish\\trash\\vaultTrash_x\\a.md'`;
      const trashSpy = vi.spyOn(f.engine, "trashVaultDoc").mockImplementation((docId, params, actorId, options) => {
        if (failA && docId === docA) {
          return { ok: false, code: "VAULT_TRASH_FAILED", message: rawFailure } as never;
        }
        return originalTrash(docId, params, actorId, options);
      });
      try {
        const partial = svc.rollback(started.runId, { actor: ACTOR, verifiedOwner: true, confirmed: true });
        expect(partial.status).toBe("rolled_back");
        expect(partial.rollback.rolledBackDocs).toBe(1);
        expect(partial.rollback.skippedDocs).toBe(1);
        expect(partial.rollback.available).toBe(true);
        const msg = String(partial.rollback.message ?? "");
        expect(msg).toContain("已撤回 1 篇，1 篇未撤回");
        expect(msg).toContain("回收站");
        expect(msg).toContain("VAULT_TRASH_FAILED");
        // Real trash failure must NOT be mislabeled as "modified / updated version".
        expect(msg).not.toContain("已被修改");
        expect(msg).not.toContain("更新版本");
        // P2-8: stageLabel prefers the real detailed persisted label, not the hardcoded short one.
        expect(partial.stageLabel).toBe(msg);
        expect(partial.stageLabel).not.toBe("已撤回本次写入");
        expect(partial.rollback.skipped).toEqual([
          expect.objectContaining({ relPath: "a.md", category: "trash_failed", code: "VAULT_TRASH_FAILED" }),
        ]);
        const failedItem = partial.items.find((i) => i.id === "sl_1")!;
        // The doc is still committed in the Vault (rollback failed), so its outcome stays
        // committed and the real rollback failure is carried by commitError / errors / rollback.skipped.
        expect(failedItem.outcome).toBe("committed");
        expect(String(failedItem.commitError)).toContain("撤回失败");
        expect(String(failedItem.commitError)).toContain("VAULT_TRASH_FAILED");
        expect(partial.errors.some((e) => e.relPath === "a.md" && e.message.includes("VAULT_TRASH_FAILED"))).toBe(true);
        // No local absolute path / temp token leaks anywhere in the response.
        expectNoLeak(partial, [f.root, f.dir, f.dataDir, "zzhexrime"]);
        // The other doc was really trashed; the failed one was not deleted.
        expect(f.engine.getVaultDocDetail(docB).ok).toBe(false);
        expect(f.engine.getVaultDocDetail(docA).ok).toBe(true);

        // Retry the rollback: the remaining committed doc is now removable and gets trashed.
        failA = false;
        const retry = svc.rollback(started.runId, { actor: ACTOR, verifiedOwner: true, confirmed: true });
        expect(retry.status).toBe("rolled_back");
        expect(retry.rollback.rolledBackDocs).toBe(2);
        expect(retry.rollback.skippedDocs).toBe(0);
        expect(retry.rollback.available).toBe(false);
        expect(String(retry.rollback.message)).toBe("已撤回 2 篇。");
        expect(f.engine.getVaultDocDetail(docA).ok).toBe(false);
        // Fully rolled back -> repeated rollback is an idempotent read.
        const again = svc.rollback(started.runId, { actor: ACTOR, verifiedOwner: true, confirmed: true });
        expect(again.status).toBe("rolled_back");
        expect(again.rollback.rolledBackDocs).toBe(2);
      } finally {
        trashSpy.mockRestore();
      }
    } finally {
      svc.dispose();
    }
  });

  it("keeps the version-changed guard message distinct from trash failures", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE } });
    const run1 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: false, clientRequestId: "ver-1" })).runId;
    await waitStatus(f, run1, ["ready_for_confirm"]);
    const done1 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run1 }));
    expect(done1.status).toBe("completed");
    writeFileSync(join(f.root, "a.md"), `${ARTICLE}\n第二版补充：开关高度统一到一米三。\n`, "utf8");
    const run2 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: false, clientRequestId: "ver-2" })).runId;
    await waitStatus(f, run2, ["ready_for_confirm"]);
    const done2 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run2 }));
    expect(done2.status).toBe("completed");
    expect(done2.counts.updated).toBe(1);

    const svc = createIntakeService(f, { autoStart: false });
    try {
      const rolled = svc.rollback(run2, { actor: ACTOR, verifiedOwner: true, confirmed: true });
      expect(rolled.status).toBe("completed");
      expect(rolled.rollback.rolledBackDocs).toBe(0);
      expect(rolled.rollback.skippedDocs).toBe(1);
      expect(rolled.rollback.available).toBe(true);
      const msg = String(rolled.rollback.message ?? "");
      expect(msg).toContain("已更新");
      expect(msg).toContain("已被修改");
      expect(msg).not.toContain("回收站");
      expect(rolled.rollback.skipped?.[0]?.category).toBe("changed");
      expect(f.engine.getVaultDocDetail(done1.items[0]!.docId!).ok).toBe(true);
    } finally {
      svc.dispose();
    }
  });
});

describe("P2-11 supersedesEntryId — updating a file supersedes its previous summary memory", () => {
  it("writes M2 with supersedesEntryId=M1, marks M1 superseded and keeps only M2 active; falls back safely if M1 was forgotten", async () => {
    const f = createFixture({
      files: { "a.md": ARTICLE },
      autoStart: true,
      model: { presets: { "a.md": { summary: "第一版摘要：预算与水电要点", tags: ["装修"], title: "装修总则" } } },
    });
    const run1 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "sup-1" })).runId;
    await waitStatus(f, run1, ["ready_for_confirm"]);
    const done1 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run1 }));
    expect(done1.status).toBe("completed");
    const item1 = done1.items[0]!;
    const m1 = item1.memoryEntryId!;
    expect(m1).toBeTruthy();
    const m1Detail = f.engine.getMemoryDetail(m1);
    expect(m1Detail.ok).toBe(true);
    if (m1Detail.ok) expect(m1Detail.data.status).toBe("active");

    // File content changes -> run 2 updates the same Vault document.
    f.modelState.presets["a.md"] = { summary: "第二版摘要：新增开关高度要点", tags: ["装修"], title: "装修总则" };
    writeFileSync(join(f.root, "a.md"), `${ARTICLE}\n补充：开关高度统一到一米三。\n`, "utf8");
    const run2 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "sup-2" })).runId;
    await waitStatus(f, run2, ["ready_for_confirm"]);
    const done2 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run2 }));
    expect(done2.status).toBe("completed");
    const item2 = done2.items[0]!;
    expect(item2.needsUpdate).toBe(true);
    expect(item2.outcome).toBe("updated");
    expect(item2.docId).toBe(item1.docId);
    expect(item2.docVersion).toBe(2);
    const m2 = item2.memoryEntryId!;
    expect(m2).toBeTruthy();
    expect(m2).not.toBe(m1);

    const oldMem = f.engine.getMemoryDetail(m1);
    expect(oldMem.ok).toBe(true);
    if (oldMem.ok) expect(oldMem.data.status).toBe("superseded");
    const newMem = f.engine.getMemoryDetail(m2);
    expect(newMem.ok).toBe(true);
    if (newMem.ok) {
      expect(newMem.data.status).toBe("active");
      expect(newMem.data.supersedesEntryId).toBe(m1);
      expect(newMem.data.body).toContain("第二版摘要");
    }
    const active = f.engine.listMemories({ limit: 50 });
    expect(active.ok).toBe(true);
    if (active.ok) {
      const ids = active.data.map((m) => m.entryId);
      expect(ids).toContain(m2);
      expect(ids).not.toContain(m1);
    }

    // If the previous summary was forgotten meanwhile, the supersede attempt fails honestly and
    // the write falls back to a plain new entry (never silently overwriting the old reference).
    f.storage.memoryDb.prepare("UPDATE mem_entries SET status = 'forgotten' WHERE entry_id = ?").run(m2);
    f.modelState.presets["a.md"] = { summary: "第三版摘要：继续更新开关位置", tags: ["装修"], title: "装修总则" };
    writeFileSync(join(f.root, "a.md"), `${ARTICLE}\n第三版补充：开关位置已统一。\n`, "utf8");
    const run3 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "sup-3" })).runId;
    await waitStatus(f, run3, ["ready_for_confirm"]);
    const done3 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run3 }));
    const item3 = done3.items[0]!;
    expect(item3.memoryError).toBeUndefined();
    expect(item3.memoryEntryId).toBeTruthy();
    const m3 = item3.memoryEntryId!;
    expect(m3).not.toBe(m2);
    const mem3 = f.engine.getMemoryDetail(m3);
    expect(mem3.ok).toBe(true);
    if (mem3.ok) {
      expect(mem3.data.status).toBe("active");
      expect(mem3.data.supersedesEntryId ?? null).toBeNull();
      expect(mem3.data.body).toContain("第三版摘要");
    }
  });
});
