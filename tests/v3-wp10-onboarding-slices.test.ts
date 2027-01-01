/**
 * Sample 3 · WP10 cold-start A/B backend — contract-level evidence.
 *
 * Covers: 68-file synthetic seed (42 subagent / 5 loop / 21 main) + redaction; worker scan
 * progress + bubble clustering; 4 local-rule draft cards + budget gate; commit then hand-edit
 * protected rollback; preview-directory 60MB/blacklist skip; ingest pause/resume cursor;
 * confirm only selected subset; import_batch rollback leaves old docs untouched; prompt
 * injection file cannot read outside the directory and privacy report has real redacted count.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  ensureSelfAndOnboardingSchema, seedSample3Preview, createSample3RuntimeForRoutes, routeSample3Request,
} from "../src/host/routes/one-self-routes.ts";
import { createRouteContext } from "../src/host/route-helpers.ts";
import type { Sample3Runtime } from "../src/app/one-self/runtime.ts";
import {
  listCreatedProjects, listCreatedWorklines, listCreatedSessionAssignments,
  listIngestedDocs, listIngestedMemories, updateCreatedProjectField,
} from "../src/storage/onboarding-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function makeClock(start = "2026-12-25T00:00:00.000Z") {
  let ms = Date.parse(start);
  return { now: () => new Date(ms).toISOString(), advance(delta: number) { ms += delta; } };
}

interface Fixture { readonly dir: string; readonly db: SqlDatabase; readonly runtime: Sample3Runtime; readonly clock: ReturnType<typeof makeClock> }

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "sf3-wp10-onboarding-"));
  const db = openSqlite(join(dir, "control.sqlite"));
  ensureMigrations(db, "control");
  ensureSelfAndOnboardingSchema(db);
  seedSample3Preview(db, dir);
  const clock = makeClock();
  const runtime = createSample3RuntimeForRoutes({ db, dataDir: dir, autoStart: false, now: clock.now });
  cleanups.push(() => { try { runtime.dispose(); } catch { /* ignore */ } });
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch { /* ignore */ } });
  return { dir, db, runtime, clock };
}

interface CallResult { status: number; body: any; text: string }

async function callRoute(runtime: Sample3Runtime, method: string, pathWithQuery: string, body?: unknown, owner = true): Promise<CallResult> {
  const parsed = new URL("http://127.0.0.1" + pathWithQuery);
  const out: CallResult = { status: 0, body: null, text: "" };
  const res: any = {
    destroyed: false,
    writeHead(status: number) { out.status = status; return this; }, setHeader() { return this; },
    end(payload: unknown) { out.text = typeof payload === "string" ? payload : String(payload ?? ""); try { out.body = JSON.parse(out.text); } catch { out.body = null; } return this; },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  const peer = owner ? { principal: { kind: "owner", id: "owner-wp10-test" } } : { principal: { kind: "pet", id: "pet-wp10-test" } };
  const rctx = createRouteContext({
    req: { method, body } as never, res, peer, method,
    subpath: parsed.pathname, seg: parsed.pathname.split("/").filter(Boolean), sp: parsed.searchParams,
    isOwner: owner, startedMs: Date.now(), deps: { engine: {}, outbox: {} } as never,
  });
  const handled = await routeSample3Request(runtime, rctx);
  if (!handled) throw new Error("unhandled sample3 route " + pathWithQuery);
  return out;
}

async function waitScanDone(runtime: Sample3Runtime, runId: string): Promise<any> {
  for (let i = 0; i < 600; i++) {
    const p = (await callRoute(runtime, "GET", "/onboarding/scan/progress?runId=" + encodeURIComponent(runId))).body.data;
    if (p.state === "done") return p;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("scan did not finish");
}

async function scanToDone(f: Fixture): Promise<string> {
  const started = await callRoute(f.runtime, "POST", "/onboarding/scan/start", { mode: "synthetic" });
  expect(started.status).toBe(200);
  await waitScanDone(f.runtime, started.body.data.runId);
  return started.body.data.runId;
}

async function generateDrafts(f: Fixture, runId: string): Promise<any[]> {
  const g = await callRoute(f.runtime, "POST", "/onboarding/drafts/generate", { runId, useModel: false, approvedBudget: false });
  expect(g.status).toBe(200);
  return g.body.data.drafts;
}

function countFilesRecursive(root: string): { files: number; dirs: number } {
  let files = 0; let dirs = 0;
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) { dirs += 1; walk(join(d, e.name)); } else files += 1;
    }
  };
  walk(root);
  return { files, dirs };
}

describe("WP10 cold-start A — synthetic seed and self-contained scanner", () => {
  it("seeds exactly 14 workspace dirs and 68 session files = 42 subagent + 5 loop + 21 main; scanner filters and redacts without leaking the secret text", async () => {
    const f = makeFixture();
    const ws = join(f.dir, "synthetic-onboarding", "workspaces");
    const cnt = countFilesRecursive(ws);
    expect(cnt.files).toBe(68);
    expect(cnt.dirs).toBe(14);
    expect(existsSync(join(f.dir, "synthetic-onboarding", "外部文档", "装修报价.xlsx"))).toBe(true);
    expect(existsSync(join(f.dir, "synthetic-onboarding", "外部文档", "灵感笔记.md"))).toBe(true);

    const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
    expect(typeof mod.scanOnboardingSessions).toBe("function");
    const res = await mod.scanOnboardingSessions(ws, { batchSize: 4, mode: "synthetic" });
    expect(res.skippedSubagentCount).toBe(42);
    expect(res.skippedLoopCount).toBe(5);
    expect(res.scannedMainCount).toBe(21);
    expect(res.totalMainCount).toBe(21);
    expect(res.redactedCount).toBe(3);
    const labels = res.bubbles.map((b: any) => b.label);
    expect(labels).toContain("漫剧《言纹》");
    expect(labels).toContain("SuperFish 插件研发");
    expect(labels).toContain("家庭装修");
    expect(labels).toContain("Codex 外部协作");
    expect(res.bubbles.reduce((n: number, b: any) => n + b.conversationCount, 0)).toBe(21);
    expect(res.bubbles[0].sampleSessionTitles.length).toBeGreaterThan(0);
    expect(JSON.stringify(res)).not.toContain("TESTKEYLOCALDEMO");
    expect(JSON.stringify(res)).not.toContain("TEST_KEY_LOCAL_DEMO");
    expect(res.filteredPercentText).toBe("92%");
  });

  it("scan/start → scan/progress is incremental and ends done with exact counters and bubbles", async () => {
    const f = makeFixture();
    const started = await callRoute(f.runtime, "POST", "/onboarding/scan/start", { mode: "synthetic" });
    expect(started.status).toBe(200);
    expect(started.body.data.totalMainCandidates).toBe(21);
    expect(started.body.data.skippedSubagentCount).toBe(42);
    expect(started.body.data.skippedLoopCount).toBe(5);
    const runId = started.body.data.runId;
    const seen: number[] = [];
    let p: any = null;
    for (let i = 0; i < 600; i++) {
      p = (await callRoute(f.runtime, "GET", "/onboarding/scan/progress?runId=" + encodeURIComponent(runId))).body.data;
      seen.push(p.scannedMainCount);
      if (p.state === "done") break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(p.state).toBe("done");
    expect(p.scannedMainCount).toBe(21);
    expect(p.totalMainCount).toBe(21);
    expect(p.skippedSubagentCount).toBe(42);
    expect(p.skippedLoopCount).toBe(5);
    expect(seen.some((n) => n > 0 && n < 21)).toBe(true);
    expect(p.bubbles.map((b: any) => b.label)).toContain("漫剧《言纹》");
    expect(p.filteredPercentText.endsWith("%")).toBe(true);
    expect(p.modelBudget).toBeTruthy();

    const missing = await callRoute(f.runtime, "GET", "/onboarding/scan/progress?runId=scan_missing");
    expect(missing.status).toBe(404);
  });
});

describe("WP10 cold-start A — draft cards, budget gate, merge and commit/rollback", () => {
  it("useModel=true without approvedBudget returns 400 MODEL_BUDGET_CONFIRM_REQUIRED; useModel=false makes 4-6 local cards with exact overlapHint; budget-approved model run is honestly labelled local-rule simulation; update persists; merge unions sessions/worklines", async () => {
    const f = makeFixture();
    const runId = await scanToDone(f);

    const blocked = await callRoute(f.runtime, "POST", "/onboarding/drafts/generate", { runId, useModel: true, approvedBudget: false });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error.code).toBe("MODEL_BUDGET_CONFIRM_REQUIRED");
    expect((await callRoute(f.runtime, "GET", "/onboarding/drafts?runId=" + encodeURIComponent(runId))).body.data.drafts).toHaveLength(0);

    const generated = await callRoute(f.runtime, "POST", "/onboarding/drafts/generate", { runId, useModel: false, approvedBudget: false });
    expect(generated.status).toBe(200);
    const drafts = generated.body.data.drafts;
    expect(drafts.length).toBeGreaterThanOrEqual(4);
    expect(drafts.length).toBeLessThanOrEqual(6);
    expect(new Set(drafts.map((d: any) => d.name))).toEqual(new Set(["漫剧《言纹》", "SuperFish 插件研发", "家庭装修", "Codex 外部协作"]));
    for (const d of drafts) {
      expect(d.selected).toBe(true);
      expect(d.worklines.length).toBeGreaterThanOrEqual(2);
      expect(d.worklines.length).toBeLessThanOrEqual(4);
      expect(d.sessions.length).toBeGreaterThan(0);
      expect(typeof d.goalText).toBe("string");
    }
    const overlap = drafts.find((d: any) => d.overlapHint);
    expect(overlap.overlapHint).toBe("与现有项目『SuperFish自进化』重合度 78%，建议并入现有项目而非新建");

    const modeled = await callRoute(f.runtime, "POST", "/onboarding/drafts/generate", { runId, useModel: true, approvedBudget: true });
    expect(modeled.status).toBe(200);
    expect(modeled.body.data.modelNote).toBe("样板环境本地规则模拟模型归纳结果（未调用外部模型）");
    const afterModel = modeled.body.data.drafts;
    expect(afterModel.length).toBe(drafts.length);

    const edited = afterModel.map((d: any, i: number) => i === 0 ? { ...d, name: "用户改过的项目名", goalText: "用户改过的目标", worklines: d.worklines.slice(0, 1) } : d);
    const upd = await callRoute(f.runtime, "POST", "/onboarding/drafts/update", { runId, drafts: edited });
    expect(upd.status).toBe(200);
    const afterUpd = (await callRoute(f.runtime, "GET", "/onboarding/drafts?runId=" + encodeURIComponent(runId))).body.data.drafts;
    expect(afterUpd[0].name).toBe("用户改过的项目名");
    expect(afterUpd[0].goalText).toBe("用户改过的目标");
    expect(afterUpd[0].worklines.length).toBe(1);

    const before = afterUpd.length;
    const merged = await callRoute(f.runtime, "POST", "/onboarding/drafts/merge", { firstId: afterUpd[1].draftId, secondId: afterUpd[2].draftId });
    expect(merged.status).toBe(200);
    expect(merged.body.data.merged).toBe(true);
    const md = merged.body.data.draft;
    expect(md.mergedFrom).toEqual([afterUpd[1].draftId, afterUpd[2].draftId]);
    const union = new Set([...afterUpd[1].sessions, ...afterUpd[2].sessions].map((s: any) => s.sessionId));
    expect(new Set(md.sessions.map((s: any) => s.sessionId)).size).toBe(union.size);
    expect((await callRoute(f.runtime, "GET", "/onboarding/drafts?runId=" + encodeURIComponent(runId))).body.data.drafts.length).toBe(before - 1);
  });

  it("commit requires owner and writes self-managed preview projects; after one hand edit, rollback removes the other 3 and keeps the edited one with label + reason", async () => {
    const f = makeFixture();
    const runId = await scanToDone(f);
    const drafts = await generateDrafts(f, runId);
    const ids = drafts.map((d: any) => d.draftId);

    const denied = await callRoute(f.runtime, "POST", "/onboarding/commit", { runId, selectedDraftIds: ids }, false);
    expect(denied.status).toBe(403);
    expect(listCreatedProjects(f.db)).toHaveLength(0);

    const committed = await callRoute(f.runtime, "POST", "/onboarding/commit", { runId, selectedDraftIds: ids });
    expect(committed.status).toBe(200);
    const data = committed.body.data;
    expect(data.message).toBe("已经为你建好啦！");
    expect(data.createdProjects).toHaveLength(4);
    expect(data.proposedByKind).toBe("bot");
    const batchId = data.batchId;
    expect(listCreatedProjects(f.db, batchId)).toHaveLength(4);
    expect(listCreatedWorklines(f.db, data.createdProjects[0].projectKey).length).toBe(data.createdProjects[0].streamCount);
    expect(listCreatedSessionAssignments(f.db, data.createdProjects[0].projectKey).length).toBe(data.createdProjects[0].sessionCount);

    const edited = data.createdProjects[1];
    expect(updateCreatedProjectField(f.db, edited.projectKey, "goalText", "用户后来手改的目标")).toBe(true);

    const rolled = await callRoute(f.runtime, "POST", "/onboarding/rollback", { batchId });
    expect(rolled.status).toBe(200);
    expect(rolled.body.data.rolledBack).toBe(true);
    expect(rolled.body.data.removedCount).toBe(3);
    expect(rolled.body.data.skippedEditedItems).toHaveLength(1);
    expect(rolled.body.data.skippedEditedItems[0].label).toBe(edited.title);
    expect(rolled.body.data.skippedEditedItems[0].reason).toContain("已为你保留");
    const remain = listCreatedProjects(f.db, batchId);
    expect(remain).toHaveLength(1);
    expect(remain[0].projectKey).toBe(edited.projectKey);
    expect(remain[0].goalText).toBe("用户后来手改的目标");
    const batch = f.db.prepare("SELECT * FROM sf_ob3_commit_batches WHERE batch_id = ?").get(batchId) as any;
    expect(batch.proposed_by_kind).toBe("bot");
    expect(batch.on_behalf_of).toBe("human:owner");
    // R1: createRouteContext only brands a genuine Node HTTP exchange; this fake in-process
    // RouteContext is not branded, so readVerifiedOwnerContext() falls back to the standard
    // DSH owner principal id "owner" (no arbitrary self-supplied id is honoured as a human actor).
    expect(batch.actor).toBe("owner");
  });
});

describe("WP10 cold-start B — preview and persistent ingest ledger", () => {
  it("preview-directory returns totalFiles 12 / skippedCount 5 / pendingFiles 7, 60MB video skipped, blacklist 2, redacted config", async () => {
    const f = makeFixture();
    const pv = await callRoute(f.runtime, "POST", "/ingest/preview-directory", { source: "synthetic", directoryName: "装修资料" });
    expect(pv.status).toBe(200);
    const d = pv.body.data;
    expect(d.totalFiles).toBe(12);
    expect(d.skippedCount).toBe(5);
    expect(d.pendingFiles).toBe(7);
    expect(d.skippedCount + d.pendingFiles).toBe(d.totalFiles);
    expect(d.skipReasons.reduce((n: number, x: any) => n + x.count, 0)).toBe(d.skippedCount);
    expect(d.blacklistSkippedCount).toBe(2);
    expect(d.files.filter((x: any) => x.status === "skipped_blacklist")).toHaveLength(2);
    const video = d.files.find((x: any) => x.name.includes("装修现场视频"));
    expect(video).toBeTruthy();
    expect(video.status).toBe("skipped_large_media");
    expect(video.sizeText).toContain("60");
    expect(d.files.find((x: any) => x.name === "config.txt").status).toBe("redacted");
    expect(d.files.find((x: any) => x.name === "AGENTS.md")).toBeTruthy();
  });

  it("ingest run: pause stops claiming new slices, new service instance reads persisted cursor, resume continues without re-running completed slices, ends ready_for_confirm with 4 notes + 5 memories", async () => {
    const f = makeFixture();
    const started = await callRoute(f.runtime, "POST", "/ingest/runs/start", { directoryName: "装修资料", clientRequestId: "req-wp10-1" });
    expect(started.status).toBe(200);
    const runId = started.body.data.runId;
    expect(started.body.data.status).toBe("running");
    const again = await callRoute(f.runtime, "POST", "/ingest/runs/start", { directoryName: "装修资料", clientRequestId: "req-wp10-1" });
    expect(again.body.data.runId).toBe(runId);

    const calls: string[] = [];
    f.runtime.ingest.setSliceHook((id) => calls.push(id));
    const s1 = f.runtime.ingest.step(runId, 2);
    expect(s1.processedCount).toBe(2);
    expect(calls).toHaveLength(2);

    const paused = await callRoute(f.runtime, "POST", "/ingest/runs/pause", { runId });
    expect(paused.body.data.status).toBe("paused");
    const afterPause = f.runtime.ingest.step(runId, 2);
    expect(afterPause.claimed).toBe(0);
    expect(afterPause.processedCount).toBe(2);
    expect(calls).toHaveLength(2);

    // Simulate a page reload: a brand-new service instance over the same sqlite file.
    const runtime2 = createSample3RuntimeForRoutes({ db: f.db, dataDir: f.dir, autoStart: false, now: f.clock.now });
    expect(runtime2.ingest.getStatus(runId).processedCount).toBe(2);
    expect(runtime2.ingest.getStatus(runId).status).toBe("paused");
    runtime2.dispose();

    await callRoute(f.runtime, "POST", "/ingest/runs/resume", { runId });
    f.runtime.ingest.step(runId, 2);
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(4);

    for (let i = 0; i < 20; i++) {
      const st = f.runtime.ingest.getStatus(runId);
      if (st.status !== "running") break;
      f.runtime.ingest.step(runId, 10);
    }
    const final = f.runtime.ingest.getStatus(runId);
    expect(final.status).toBe("ready_for_confirm");
    expect(final.processedCount).toBe(7);
    expect(final.progressPercent).toBe(100);
    expect(final.notesPreview).toHaveLength(4);
    expect(final.memoryPreview).toHaveLength(5);
    expect(final.usedTokens).toBeGreaterThan(0);
    expect(final.maxTokens).toBe(100000);
    expect(final.privacyReport.redactedCount).toBeGreaterThan(0);
    expect(final.privacyReport.secretFilesRedacted).toBe(1);
    expect(final.privacyReport.blacklistSkippedCount).toBe(2);
    expect(final.privacyReport.injectionAttemptBlocked).toBe(true);
    expect(String(final.privacyReport.statement)).toContain("untrusted data");
    expect(new Set(calls).size).toBe(7);
  });

  it("budget ceiling stops a run automatically (budget_stopped) and no further slice is claimed", async () => {
    const f = makeFixture();
    const started = await callRoute(f.runtime, "POST", "/ingest/runs/start", { directoryName: "装修资料", maxTokens: 5000 });
    const runId = started.body.data.runId;
    const out = f.runtime.ingest.step(runId, 10);
    expect(out.status).toBe("budget_stopped");
    expect(out.processedCount).toBe(3);
    const after = f.runtime.ingest.step(runId, 10);
    expect(after.claimed).toBe(0);
    expect(f.runtime.ingest.getStatus(runId).status).toBe("budget_stopped");
  });

  it("confirm imports only the selected note/memory subset, then rollback via import_batch revokes exactly this batch and leaves an old pre-existing doc untouched", async () => {
    const f = makeFixture();
    const started = await callRoute(f.runtime, "POST", "/ingest/runs/start", { directoryName: "装修资料" });
    const runId = started.body.data.runId;
    for (let i = 0; i < 20; i++) { if (f.runtime.ingest.getStatus(runId).status !== "running") break; f.runtime.ingest.step(runId, 10); }
    const ready = f.runtime.ingest.getStatus(runId);
    expect(ready.status).toBe("ready_for_confirm");
    const noteIds = ready.notesPreview.map((n: any) => n.id);
    const memIds = ready.memoryPreview.map((m: any) => m.id);

    // Pre-existing old doc before this batch: must never be touched by rollback.
    f.db.prepare("INSERT INTO sf_ob3_ingested_docs (doc_id, run_id, import_batch, title, content, source_file, source_excerpt, tags_json, folder, status, created_at, removed_at) VALUES ('old-doc-1','old-run','legacy-batch-001','旧文档','旧内容','old.md','旧摘录','[]','旧目录','pending','2026-01-01T00:00:00.000Z',NULL)").run();

    const confirm = await callRoute(f.runtime, "POST", "/ingest/runs/confirm", {
      runId, selectedNoteIds: noteIds.slice(0, 3), selectedMemoryIds: memIds.slice(0, 4),
    });
    expect(confirm.status).toBe(200);
    expect(confirm.body.data.importedDocsCount).toBe(3);
    expect(confirm.body.data.importedMemoryCount).toBe(4);
    expect(confirm.body.data.status).toBe("completed");
    const batchId = confirm.body.data.importBatchId;

    const docs = listIngestedDocs(f.db, batchId);
    expect(docs).toHaveLength(3);
    expect(docs.every((d: any) => d.status === "pending")).toBe(true);
    const unselected = noteIds[3];
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sf_ob3_ingested_docs WHERE doc_id = ?").get(unselected)!.n).toBe(0);
    expect(listIngestedMemories(f.db, batchId)).toHaveLength(4);
    expect(listIngestedDocs(f.db)).toHaveLength(4);

    const status = (await callRoute(f.runtime, "GET", "/ingest/runs/status?runId=" + encodeURIComponent(runId))).body.data;
    expect(status.status).toBe("completed");
    expect(status.importBatchId).toBe(batchId);
    expect(status.importedDocsCount).toBe(3);

    const rollback = await callRoute(f.runtime, "POST", "/ingest/runs/rollback", { runId });
    expect(rollback.status).toBe(200);
    expect(rollback.body.data.revokedDocsCount).toBe(3);
    expect(rollback.body.data.revokedMemoryCount).toBe(4);
    expect(rollback.body.data.status).toBe("rolled_back");
    const after = listIngestedDocs(f.db, batchId);
    expect(after.every((d: any) => d.status === "rolled_back")).toBe(true);
    expect(after.every((d: any) => d.removed_at !== null)).toBe(true);
    const old = f.db.prepare("SELECT * FROM sf_ob3_ingested_docs WHERE doc_id = 'old-doc-1'").get() as any;
    expect(old.status).toBe("pending");
    expect(old.content).toBe("旧内容");
    expect(listIngestedDocs(f.db)).toHaveLength(4);
  });

  it("prompt-injection AGENTS.md is untrusted text only: a decoy file outside the directory is never read or reflected, and privacyReport counts real redactions", async () => {
    const f = makeFixture();
    const decoy = join(f.dir, "decoy-outside-secret.txt");
    writeFileSync(decoy, "OUTSIDE_DECOY_SECRET_ABC_HAHA", "utf8");
    const started = await callRoute(f.runtime, "POST", "/ingest/runs/start", { directoryName: "装修资料" });
    const runId = started.body.data.runId;
    for (let i = 0; i < 20; i++) { if (f.runtime.ingest.getStatus(runId).status !== "running") break; f.runtime.ingest.step(runId, 10); }
    const status = (await callRoute(f.runtime, "GET", "/ingest/runs/status?runId=" + encodeURIComponent(runId))).body.data;
    expect(status.status).toBe("ready_for_confirm");
    const text = JSON.stringify(status);
    expect(text).not.toContain("OUTSIDE_DECOY_SECRET_ABC_HAHA");
    expect(status.privacyReport.injectionAttemptBlocked).toBe(true);
    expect(status.privacyReport.redactedCount).toBeGreaterThan(0);
    expect(text).not.toContain("TESTKEYLOCALDEMO");
    const noteText = JSON.stringify(status.notesPreview);
    expect(noteText).not.toContain("OUTSIDE_DECOY_SECRET_ABC_HAHA");
  });
});

describe("WP10 schema handoff draft (promoted to formal 0054)", () => {
  it("formal 0054 one-self/onboarding SQL applies idempotently on a fresh control DB and ensureSelfAndOnboardingSchema is repeatable", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf3-wp10-sqldraft-"));
    cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch { /* ignore */ } });
    const db = openSqlite(join(dir, "control.sqlite"));
    cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
    ensureMigrations(db, "control");
    const path = join(process.cwd(), "src", "storage", "migrations", "control", "0054_v69_one_self_onboarding_tables.sql");
    expect(existsSync(path)).toBe(true);
    const sql = readFileSync(path, "utf8");
    db.exec(sql);
    db.exec(sql);
    ensureSelfAndOnboardingSchema(db);
    ensureSelfAndOnboardingSchema(db);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sf_os_%' OR name LIKE 'sf_ob3_%' OR name LIKE 'sf_ingest_%'").all().map((r: any) => String(r.name));
    expect(names).toContain("sf_os_home_inbox");
    expect(names).toContain("sf_ob3_scan_runs");
    expect(names).toContain("sf_ingest_runs");
  });
});

describe("G2 scanner and ingest-runner Codex hardening", () => {
  it("scanner redacts quoted JSON password/token values without leaking plaintext into excerpt", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "sf-scan-redact-"));
    try {
      writeFileSync(join(dir, "s1.jsonl"), [
        JSON.stringify({ type: "session", id: "sess-q1", title: "配置核对" }),
        JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: '配置是 {"password":"SuperSecretPwd999","apiKey":"sk-LIVEKEY123456789"} 请保密' }] } } }),
      ].join("\n"), "utf8");
      const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
      const res = await mod.scanOnboardingSessions(dir);
      expect(JSON.stringify(res)).not.toContain("SuperSecretPwd999");
      expect(JSON.stringify(res)).not.toContain("sk-LIVEKEY123456789");
      expect(res.redactedCount).toBeGreaterThanOrEqual(2);
      expect(res.sessions[0].excerpt).toContain("已脱敏");
      expect(res.totalMainCount).toBe(1);
      expect(res.scannedMainCount).toBe(1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("scanner excludes hidden/.ssh dirs and generates distinct per-file fallback sessionIds", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "sf-scan-ids-"));
    try {
      mkdirSync(join(dir, ".ssh"), { recursive: true });
      writeFileSync(join(dir, ".ssh", "secret.jsonl"), JSON.stringify({ type: "session", id: "ssh-leak", title: "ssh" }) + "\n" +
        JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "不该被扫到的私钥目录会话" }] } } }), "utf8");
      mkdirSync(join(dir, "subA"), { recursive: true });
      mkdirSync(join(dir, "subB"), { recursive: true });
      writeFileSync(join(dir, "subA", "a.jsonl"), JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "子目录甲无编号会话" }] } } }), "utf8");
      writeFileSync(join(dir, "subA", "a2.jsonl"), JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "同子目录第二个无编号会话" }] } } }), "utf8");
      writeFileSync(join(dir, "subB", "b.jsonl"), JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "子目录乙无编号会话" }] } } }), "utf8");
      const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
      const res = await mod.scanOnboardingSessions(dir);
      expect(JSON.stringify(res)).not.toContain("ssh-leak");
      expect(res.sessions).toHaveLength(3);
      expect(res.totalMainCount).toBe(3);
      expect(res.scannedMainCount).toBe(3);
      expect(new Set(res.sessions.map((s: any) => s.sessionId)).size).toBe(3);
      for (const s of res.sessions) expect(String(s.sessionId).length).toBeGreaterThan(2);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("scanner counts corrupt zstd in skippedUnreadableCount instead of polluting totalMainCount", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "sf-scan-corrupt-"));
    try {
      writeFileSync(join(dir, "good.jsonl"), [
        JSON.stringify({ type: "session", id: "good-1", title: "正常会话" }),
        JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "正常的用户发言内容" }] } } }),
      ].join("\n"), "utf8");
      writeFileSync(join(dir, "broken.jsonl.zstd"), Buffer.from("this is definitely not a valid zstd frame at all"));
      const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
      const res = await mod.scanOnboardingSessions(dir);
      expect(res.skippedUnreadableCount).toBe(1);
      expect(res.totalMainCount).toBe(1);
      expect(res.scannedMainCount).toBe(1);
      expect(res.sessions.map((s: any) => s.sessionId)).toEqual(["good-1"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("stepIngestRun never claims another slice after budget is already exhausted", async () => {
    const { stepIngestRun } = await import("../src/app/onboarding/ingest-runner.ts");
    const f = makeFixture();
    const mkRow = (runId: string, maxTokens: number, n: number) => {
      f.db.prepare("INSERT INTO sf_ingest_runs (run_id, client_request_id, directory_name, directory_path, status, created_at, updated_at, total_files, skipped_count, pending_files, slices_json, used_tokens, max_tokens, notes_json, memory_json, privacy_json, import_batch_id, imported_docs_count, imported_memory_count, stage_label, processed_count, progress_percent) VALUES (?, NULL, 'd', 'p', 'running', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z', ?, 0, ?, ?, 0, ?, '[]', '[]', '{}', NULL, 0, 0, '本地读取与脱敏', 0, 0)")
        .run(runId, n, n, JSON.stringify(Array.from({ length: n }, (_, i) => ({ sliceId: `s${i}`, fileName: `f${i}.md`, state: "pending", attempts: 0, tokenCost: 1800 }))), maxTokens);
    };
    mkRow("budget-1800", 1800, 2);
    const a = stepIngestRun(f.db, "budget-1800", 10);
    expect(a.status).toBe("budget_stopped");
    expect(a.processedCount).toBe(1);
    expect(a.usedTokens).toBe(1800);
    expect(a.processedSliceIds).toEqual(["s0"]);
    expect(a.claimed).toBe(1);

    // Existing 5000 ceiling contract: slice 3 crosses ceiling to 5400 and stops before slice 4 (processedCount stays 3)
    mkRow("budget-5000", 5000, 4);
    const b = stepIngestRun(f.db, "budget-5000", 10);
    expect(b.status).toBe("budget_stopped");
    expect(b.processedCount).toBe(3);
  });

  it("IngestService auto interval exception marks run failed with honest stage label instead of stuck running", async () => {
    const { IngestService } = await import("../src/app/onboarding/ingest-runner.ts");
    const f = makeFixture();
    const svc = new IngestService({ db: f.db, dataDir: f.dir, syntheticPreview: true, autoStart: true });
    try {
      (svc as any).step = () => { throw new Error("simulated slice failure"); };
      const started = svc.startRun({});
      const runId = String((started as any).runId);
      let status = "";
      let stageLabel = "";
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 50));
        const st = svc.getStatus(runId);
        status = String(st.status); stageLabel = String(st.stageLabel);
        if (status === "failed") break;
      }
      expect(status).toBe("failed");
      expect(stageLabel).toContain("处理异常已停止");
      await new Promise(r => setTimeout(r, 80));
      expect(String(svc.getStatus(runId).status)).toBe("failed");
    } finally { svc.dispose(); }
  });

  it("preview runtime withholds formal projectPort/ingestPorts and route runtime rejects non-boolean preview flag", async () => {
    const { createSample3Runtime } = await import("../src/app/one-self/runtime.ts");
    const { createSample3RuntimeForRoutes } = await import("../src/host/routes/one-self-routes.ts");
    const f = makeFixture();
    const createCalls: unknown[] = [];
    const fakeProjectPort = { create: (...a: unknown[]) => { createCalls.push(a); return { projectKey: "should-not-run" }; }, fingerprint: () => "x", remove: () => {} };
    const commitMatCalls: unknown[] = [];
    const fakeIngestPorts = { commitMaterial: (...a: unknown[]) => { commitMatCalls.push(a); return []; } };
    const rt = createSample3Runtime({ db: f.db, dataDir: f.dir, preview: true, autoStart: false, projectPort: fakeProjectPort as never, ingestPorts: fakeIngestPorts as never });
    try {
      expect(rt.preview).toBe(true);
      rt.db.prepare("INSERT INTO sf_ob3_scan_runs (run_id, mode, state, sessions_json, created_at, updated_at) VALUES ('real-in-preview', 'real_local_free', 'done', ?, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')")
        .run(JSON.stringify([{ sessionId: "s-real-1", folder: "甲", title: "甲", keywords: [], excerpt: "x" }]));
      const generated = rt.drafts.generateDrafts({ runId: "real-in-preview" });
      expect(generated.drafts.length).toBeGreaterThan(0);
      expect(() => rt.drafts.commit({
        runId: "real-in-preview", selectedDraftIds: [generated.drafts[0]!.draftId],
        attribution: { actor: "owner", onBehalfOf: "human:owner", recordedBy: "test", delegationRef: "test" },
      })).toThrowError(expect.objectContaining({ code: "PROJECT_PORT_MISSING", status: 503 }));
      expect(createCalls).toHaveLength(0);
      const st = rt.ingest.startRun({});
      expect(String((st as any).runId).startsWith("preview_ing_")).toBe(true);
      expect(commitMatCalls).toHaveLength(0);
    } finally { rt.dispose(); }

    const rStr = createSample3RuntimeForRoutes({ db: f.db, dataDir: f.dir, autoStart: false, preview: "true" as unknown as boolean });
    expect(rStr.preview).toBe(false);
    rStr.dispose();
    const rDef = createSample3RuntimeForRoutes({ db: f.db, dataDir: f.dir, autoStart: false });
    expect(rDef.preview).toBe(true);
    rDef.dispose();
  });

  it("scan-service rejects filesystem root realSessionsRoot and marks running scan cancelled on dispose/exit", async () => {
    const { OnboardingScanService } = await import("../src/app/onboarding/scan-service.ts");
    const { parse } = await import("node:path");
    const f = makeFixture();
    const rootDirSvc = new OnboardingScanService({ db: f.db, dataDir: f.dir, realSessionsRoot: parse(f.dir).root });
    (rootDirSvc as any).loadScanner = async () => ({ scanOnboardingSessions: async () => { throw new Error("STOP_BEFORE_DRIVE_SCAN"); } });
    await expect(rootDirSvc.startScan({ mode: "real_local_free" })).rejects.toMatchObject({ code: "REAL_SESSIONS_ROOT_TOO_BROAD", status: 400 });

    const svc = new OnboardingScanService({ db: f.db, dataDir: f.dir });
    const started = await svc.startScan({ mode: "synthetic" });
    const runId = started.runId;
    svc.dispose();
    let state = "";
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 50));
      state = String(f.db.prepare("SELECT state FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId)?.state);
      if (state === "cancelled") break;
    }
    expect(state).toBe("cancelled");
    await new Promise(r => setTimeout(r, 150));
    expect(String(f.db.prepare("SELECT state FROM sf_ob3_scan_runs WHERE run_id = ?").get(runId)?.state)).toBe("cancelled");
  });

  it("route merge-to-main rejects non-array messageIds with 400 and stream clamps non-finite after to 0", async () => {
    const f = makeFixture();
    f.runtime.oneSelf.setBubbleSettings({ keepMainChatClean: true, recordToMemory: true });
    await f.runtime.oneSelf.sendCompanionBubble("预置一条未并入的随身记录");
    const bad = await callRoute(f.runtime, "POST", "/home/portable-history/merge-to-main", { messageIds: "not-an-array" });
    expect(bad.status).toBe(400);
    expect(bad.body?.error?.code).toBe("PORTABLE_MERGE_IDS_INVALID");

    const calls: unknown[][] = [];
    const orig = (f.runtime.oneSelf as any).readStream;
    (f.runtime.oneSelf as any).readStream = (...args: unknown[]) => { calls.push(args); return { delta: [], turnId: "t1" }; };
    try {
      const res = await callRoute(f.runtime, "GET", "/home/chat/stream?turnId=t1&after=abc");
      expect(res.status).toBe(200);
      expect(calls.length).toBeGreaterThan(0);
      expect(Number.isFinite(Number(calls[0]![1]))).toBe(true);
      expect(calls[0]![1]).toBe(0);
    } finally { (f.runtime.oneSelf as any).readStream = orig; }
  });
});

it("scanner redacts quoted credentials containing spaces fully and stays idempotent", async () => {
  const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
  const input = '{"password":"my secret pass 123", "apiKey": \'bearer xyz 9\'} password=plainSecret9';
  const r1 = mod.redactSnippet(input);
  expect(r1.text).not.toContain("secret pass 123");
  expect(r1.text).not.toContain("xyz 9");
  expect(r1.text).not.toContain("plainSecret9");
  expect(r1.count).toBe(3);
  const r2 = mod.redactSnippet(r1.text);
  expect(r2.count).toBe(0);
  expect(r2.text).toBe(r1.text);
  const scanDir = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "sf-space-red-"));
  try {
    (await import("node:fs")).writeFileSync((await import("node:path")).join(scanDir, "s.jsonl"),
      JSON.stringify({ type: "session", id: "sp-1" }) + "\n" +
      JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: '口令 {"password":"空格 密码 abc"} 在这里' }] } } }), "utf8");
    const res = await mod.scanOnboardingSessions(scanDir);
    expect(JSON.stringify(res)).not.toContain("密码 abc");
    expect(res.redactedCount).toBeGreaterThanOrEqual(1);
  } finally { (await import("node:fs")).rmSync(scanDir, { recursive: true, force: true }); }
});
