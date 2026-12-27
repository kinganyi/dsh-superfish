/**
 * W3 self line — G2 review yellow items Y1–Y4 regression evidence.
 * Covers: pending follow-up disclosure (Y1), strict scan mode + real bubbles (Y2),
 * scan diagnostics persistence/UI contract (Y3), incremental streaming without pre-scan (Y4).
 */
import { describe, expect, it, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";
import { createOnboardingProjectPort } from "../src/app/onboarding/project-port.ts";
import { OnboardingScanService, resolveOnboardingScannerPath } from "../src/app/onboarding/scan-service.ts";
import { scanOnboardingSessions } from "../src/host/assets/onboarding-scanner.mjs";

const owner = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "owner_panel:w3-self" };

function scanDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

function writeSession(file: string, sessionId: string, title: string, folder: string, text = "讨论一下这个月的计划"): void {
  writeFileSync(file, [
    JSON.stringify({ type: "session", id: sessionId, title, folder }),
    JSON.stringify({ type: "user/message", text }),
  ].join("\n"));
}

async function waitDone(scans: OnboardingScanService, runId: string) {
  for (let i = 0; i < 1000; i++) {
    const p = scans.getProgress(runId);
    if (p.state === "done" || p.state === "cancelled") return p;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("scan did not finish");
}

describe("W3-self Y1 pending follow-up disclosure", () => {
  it("Y1: goalText + recommendedBots are disclosed as pendingFollowUps in DTO, message and persisted receipt", () => {
    const dir = scanDir("sf-w3-y1-");
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    onTestFinished(() => { try { storage.close(); } catch { /* ignore */ } });
    const db = storage.controlDb;
    const engine = new SuperfishEngine(storage);
    const drafts = new OnboardingDraftService({ db, projectPort: createOnboardingProjectPort(engine) });
    db.prepare(`INSERT INTO sf_ob3_scan_runs (run_id, mode, state, sessions_json, created_at, updated_at)
      VALUES ('y1-run', 'real_local_free', 'done', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`)
      .run(JSON.stringify([{ sessionId: "y1-sess-1", folder: "调研", title: "调研记录" }]));
    const [draft] = drafts.generateDrafts({ runId: "y1-run" }).drafts;
    drafts.updateDrafts({ runId: "y1-run", drafts: [{ ...draft, goalText: "把调研做完", recommendedBots: [{ name: "调研助手", selected: true }] }] });
    const chosen = drafts.listDrafts("y1-run")[0]!;

    const receipt = drafts.commit({ runId: "y1-run", selectedDraftIds: [chosen.draftId], attribution: owner });
    expect(receipt.pendingFollowUps).toHaveLength(2);
    expect(receipt.pendingFollowUps).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "goalText", status: "pending_owner_confirmation", reason: expect.stringContaining("未自动写入") }),
      expect.objectContaining({ field: "recommendedBots", status: "pending_owner_confirmation", reason: expect.stringContaining("未自动写入") }),
    ]));
    expect(receipt.message).toContain("尚未应用");
    expect(receipt.createdProjects[0]!.pendingActions).toEqual(["goal_review", "member_appointment"]);

    // Persisted snapshot/receipt must carry the same pending state (no silent drop).
    const row = db.prepare("SELECT snapshot_json FROM sf_ob3_commit_items WHERE batch_id=?").get(receipt.batchId) as { snapshot_json: string };
    const saved = JSON.parse(row.snapshot_json) as { pendingFollowUps: Array<{ field: string; status: string }> };
    expect(saved.pendingFollowUps.map((x) => x.field)).toEqual(["goalText", "recommendedBots"]);
    expect(saved.pendingFollowUps.every((x) => x.status === "pending_owner_confirmation")).toBe(true);
    const audit = db.prepare("SELECT detail_json FROM sf_ob3_audit_log WHERE action='onboarding_commit' AND target_id=?").get(receipt.batchId) as { detail_json: string };
    expect(audit.detail_json).toContain("pendingFollowUps");

    // The unsupported fields are NOT silently applied: no goal proposal / member row exists.
    expect(Number(db.prepare("SELECT count(*) AS n FROM sf_goal_proposals").get()?.n ?? 0)).toBe(0);
    expect(Number(db.prepare("SELECT count(*) AS n FROM sf_project_memberships").get()?.n ?? 0)).toBe(0);

    // Idempotent replay also returns the same pending follow-ups (read from the persisted receipt).
    const replay = drafts.commit({ runId: "y1-run", selectedDraftIds: [chosen.draftId], attribution: owner });
    expect(replay.pendingFollowUps?.map((x) => x.field)).toEqual(["goalText", "recommendedBots"]);
  });
});

describe("W3-self Y2 scan mode and real bubbles", () => {
  it("Y2: unknown mode is rejected 400; a real folder named 展会预算 does not become 家庭装修; empty real dir → 0 drafts", async () => {
    const dir = scanDir("sf-w3-y2-");
    const logs = join(dir, "logs"); mkdirSync(logs);
    writeSession(join(logs, "budget.jsonl"), "11111111-1111-4111-8111-111111111111", "展会预算报价", "展会");
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    onTestFinished(() => { try { storage.close(); } catch { /* ignore */ } });
    const scans = new OnboardingScanService({ db: storage.controlDb, dataDir: dir, realSessionsRoot: logs });
    onTestFinished(() => { try { scans.dispose(); } catch { /* ignore */ } });

    await expect(scans.startScan({ mode: "reallocal" })).rejects.toMatchObject({ code: "INVALID_SCAN_MODE", status: 400 });
    await expect(scans.startScan({ mode: "synthetic_preview" })).rejects.toMatchObject({ code: "INVALID_SCAN_MODE" });

    const started = await scans.startScan({ mode: "real_local_free" });
    const done = await waitDone(scans, started.runId);
    expect(done.bubbles.length).toBe(1);
    expect(done.bubbles[0]!.label).toBe("展会");
    expect(JSON.stringify(done.bubbles)).not.toContain("家庭装修");

    const empty = scanDir("sf-w3-y2-empty-");
    const emptyScans = new OnboardingScanService({ db: storage.controlDb, dataDir: empty, realSessionsRoot: empty });
    onTestFinished(() => { try { emptyScans.dispose(); } catch { /* ignore */ } });
    const emptyStarted = await emptyScans.startScan({ mode: "real_local_free" });
    const emptyDone = await waitDone(emptyScans, emptyStarted.runId);
    expect(emptyDone).toMatchObject({ state: "done", partial: false, scannedMainCount: 0, totalMainCount: 0 });
    const drafts = new OnboardingDraftService({ db: storage.controlDb });
    expect(drafts.generateDrafts({ runId: emptyStarted.runId }).drafts).toEqual([]);
  });
});

describe("W3-self Y3 scan diagnostics persistence", () => {
  it("Y3: unreadable / too-large / truncated counters are persisted and returned with a partial-completion note", async () => {
    const dir = scanDir("sf-w3-y3-");
    const logs = join(dir, "logs"); mkdirSync(logs);
    writeSession(join(logs, "good.jsonl"), "22222222-2222-4222-8222-222222222222", "合法会话", "工作");
    writeFileSync(join(logs, "broken.zst"), "not a zstd stream");
    writeFileSync(join(logs, "huge.jsonl"), "");
    truncateSync(join(logs, "huge.jsonl"), 33 * 1024 * 1024);
    writeFileSync(join(logs, "long.jsonl"), [
      JSON.stringify({ type: "session", id: "44444444-4444-4444-8444-444444444444", title: "超长会话", folder: "工作" }),
      ...Array.from({ length: 50000 }, () => JSON.stringify({ type: "note" })),
    ].join("\n"));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    onTestFinished(() => { try { storage.close(); } catch { /* ignore */ } });
    const scans = new OnboardingScanService({ db: storage.controlDb, dataDir: dir, realSessionsRoot: logs });
    onTestFinished(() => { try { scans.dispose(); } catch { /* ignore */ } });

    const started = await scans.startScan({ mode: "real_local_free" });
    const progress = await waitDone(scans, started.runId);
    expect(progress).toMatchObject({
      partial: true, skippedUnreadableCount: 1, skippedTooLargeCount: 1, truncatedFileCount: 1,
      state: "done", completion: "completed_with_errors",
    });
    expect(String(progress.warning)).toContain("部分");
    expect(String(progress.completionNote)).toContain("不可读 1 个");
    // persisted row also holds the counters (survives a fresh service instance read)
    const again = new OnboardingScanService({ db: storage.controlDb, dataDir: dir }).getProgress(started.runId);
    expect(again).toMatchObject({ partial: true, skippedUnreadableCount: 1, skippedTooLargeCount: 1, truncatedFileCount: 1 });

    // All inputs fail -> still state done but clearly completed_with_errors (not a false success).
    const allBad = scanDir("sf-w3-y3-bad-");
    writeFileSync(join(allBad, "broken.zst"), "broken");
    const badScans = new OnboardingScanService({ db: storage.controlDb, dataDir: allBad, realSessionsRoot: allBad });
    onTestFinished(() => { try { badScans.dispose(); } catch { /* ignore */ } });
    const badStarted = await badScans.startScan({ mode: "real_local_free" });
    const badProgress = await waitDone(badScans, badStarted.runId);
    expect(badProgress).toMatchObject({ state: "done", partial: true, completion: "completed_with_errors", skippedUnreadableCount: 1 });
    expect(badProgress.completionNote).toBeTruthy();
  });
});

describe("W3-self Y4 streaming delta and no pre-scan", () => {
  it("Y4: worker messages carry O(N) total elements (not N²); startScan returns before scanning; final snapshot complete", async () => {
    const dir = scanDir("sf-w3-y4-");
    const logs = join(dir, "logs"); mkdirSync(logs);
    const N = 24;
    for (let i = 0; i < N; i++) {
      writeSession(join(logs, `${String(i).padStart(2, "0")}.jsonl`), `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`, `会话 ${i}`, "项目甲");
    }

    // Direct scanner: onBatch payloads are deltas (sum exactly N, never a quadratic replay).
    let batched = 0; const sizes: number[] = [];
    const result = await scanOnboardingSessions(logs, { mode: "real_local_free", batchSize: 4, onBatch: (p: any) => {
      batched += p.sessions.length; sizes.push(p.sessions.length);
    } });
    expect(batched).toBe(N);
    expect(sizes.every((n) => n <= 4)).toBe(true);
    expect(batched).toBeLessThanOrEqual(2 * N);
    expect(result.sessions.map((s: any) => s.sessionId).length).toBe(N);

    // Real worker messages: count elements across every batch+done payload.
    const worker = new Worker(resolveOnboardingScannerPath()!, { workerData: { rootDir: logs, mode: "real_local_free", batchSize: 4 } });
    let totalElements = 0; let doneCount = 0;
    await new Promise<void>((resolve, reject) => {
      worker.on("message", (m: any) => {
        if (m.type === "batch") totalElements += Array.isArray(m.payload?.sessions) ? m.payload.sessions.length : 0;
        if (m.type === "done") { totalElements += m.payload.sessions.length; doneCount = m.payload.sessions.length; resolve(); }
        if (m.type === "error") reject(new Error(String(m.message)));
      });
      worker.once("error", reject);
    });
    await worker.terminate();
    expect(doneCount).toBe(N);
    expect(totalElements).toBeLessThanOrEqual(2 * N);

    // Service does not pre-scan: returns immediately with totalsPending and no total count.
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    onTestFinished(() => { try { storage.close(); } catch { /* ignore */ } });
    const scans = new OnboardingScanService({ db: storage.controlDb, dataDir: dir, realSessionsRoot: logs, });
    onTestFinished(() => { try { scans.dispose(); } catch { /* ignore */ } });
    expect((scans as unknown as { loadScanner?: unknown }).loadScanner).toBeUndefined();
    const started = await scans.startScan({ mode: "real_local_free" });
    expect(started.totalsPending).toBe(true);
    expect(started.totalMainCandidates).toBe(0);
    const p = await waitDone(scans, started.runId);
    expect(p).toMatchObject({ state: "done", scannedMainCount: N, totalMainCount: N, partial: false });
    expect(p.bubbles.reduce((a, b) => a + b.conversationCount, 0)).toBe(N);
    expect(scans.getScanSessions(started.runId)).toHaveLength(N);
  });
});
