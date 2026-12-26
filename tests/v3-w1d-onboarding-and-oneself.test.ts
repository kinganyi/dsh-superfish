import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { zstdCompressSync } from "node:zlib";
import { it, expect, onTestFinished } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { resolveOnboardingScannerPath } from "../src/app/onboarding/scan-service.ts";
import { createOnboardingProjectPort } from "../src/app/onboarding/project-port.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";

const owner = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "owner_panel:review" };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w1d-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  onTestFinished(() => { storage.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  const db = storage.controlDb;
  const engine = new SuperfishEngine(storage);
  const projectPort = createOnboardingProjectPort(engine);
  const drafts = new OnboardingDraftService({ db, projectPort });
  const scan = (run: string, rows: unknown[]) => {
    db.prepare(`INSERT INTO sf_ob3_scan_runs (run_id, mode, state, sessions_json, created_at, updated_at)
      VALUES (?, 'real_local_free', 'done', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run(run, JSON.stringify(rows));
    return drafts.generateDrafts({ runId: run }).drafts;
  };
  return { dir, db, engine, storage, drafts, scan, projectPort };
}
const session = (id: string) => ({ sessionId: id, folder: id, title: `策划 ${id}`, keywords: [], excerpt: "新品拍摄" });

it("installed scanner resolves outside package cwd; nested DSH text and metadata are redacted", async () => {
  const { dir } = fixture();
  const lib = join(dir, "package", "lib"), assets = join(lib, "host", "assets"), rootDir = join(dir, "logs");
  mkdirSync(assets, { recursive: true }); mkdirSync(rootDir);
  const target = join(assets, "onboarding-scanner.mjs");
  copyFileSync(resolveOnboardingScannerPath()!, target);
  const path = resolveOnboardingScannerPath(pathToFileURL(join(lib, "index.js")).href);
  expect(process.cwd()).not.toContain(dir);
  expect(path).toBe(target);
  writeFileSync(join(rootDir, "x.jsonl"), [
    { type: "session/start", data: { sessionId: "native", title: "password=REDACT_ME", folder: "token=REDACT_ME" } },
    { type: "assistant/message", data: { message: { content: [{ type: "text", text: "分镜" }] } } },
    { event: { type: "user/message", data: { message: { content: [{ type: "text", text: "雪山之旅 token=REDACT_ME" }] } } } },
  ].map(row => JSON.stringify(row)).join("\n"));
  writeFileSync(join(rootDir, "z.jsonl.zst"), zstdCompressSync(Buffer.from(JSON.stringify({
    type: "user/message", sessionId: "packed", data: { content: [{ type: "text", text: "植物图鉴" }] },
  }))));
  writeFileSync(join(rootDir, "child.jsonl"), JSON.stringify({ data: { origin: "subagent" }, title: "child" }));
  writeFileSync(join(rootDir, "loop.jsonl"), JSON.stringify({ title: "sf-companion-tool-loop" }));
  const worker = new Worker(path!, { workerData: { rootDir } });
  try {
    const snapshot = await new Promise<any>((resolve, reject) => {
      worker.on("message", m => { if (m.type === "done") resolve(m.payload); if (m.type === "error") reject(new Error(m.message)); });
      worker.once("error", reject);
    });
    expect(JSON.stringify(snapshot)).not.toContain("REDACT_ME");
    expect(snapshot).toMatchObject({ skippedSubagentCount: 1, skippedLoopCount: 1, scannedMainCount: 2 });
    expect(snapshot.sessions[1]).toMatchObject({ sessionId: "packed", excerpt: "植物图鉴" });
    expect(snapshot.sessions[0]).toMatchObject({ sessionId: "native", excerpt: expect.stringContaining("雪山之旅"), keywords: ["分镜"] });
  } finally { await worker.terminate(); }
});

it("A: zero real sessions, stale selection, durable replay and owner-confirmed selective rollback", () => {
  const { engine, scan, drafts, db, projectPort } = fixture();
  expect(scan("empty", [])).toEqual([]);
  const ids = scan("a", [session("海报"), session("雪山")]).map(d => d.draftId);
  const args = { runId: "a", selectedDraftIds: [...ids, ids[0]!, "expired"], attribution: owner };
  expect(() => drafts.commit({ ...args, selectedDraftIds: [] })).toThrowError(expect.objectContaining({ status: 400 }));
  const result = drafts.commit(args);
  expect(result.skippedStaleIds).toEqual(["expired"]);
  expect(new OnboardingDraftService({ db, projectPort }).commit(args)).toEqual(result);
  expect(db.prepare("SELECT count(*) n FROM sf_projects").get()?.n).toBe(2);
  expect(db.prepare("SELECT count(*) n FROM sf_sessions WHERE project_id IS NOT NULL").get()?.n).toBe(2);
  const [first, second] = result.createdProjects;
  expect(engine.createStream({ projectKey: first!.projectKey, name: "人工追加", actorId: "owner" }).ok).toBe(true);
  expect(() => drafts.rollback(result.batchId, owner)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(drafts.rollback(result.batchId, owner, true)).toMatchObject({ removedCount: 1, removedSessionCount: 1,
    skippedEditedItems: [{ label: first!.title, reason: expect.any(String) }] });
  expect(engine.getProjectDetail(first!.projectKey).ok).toBe(true);
  expect(engine.getProjectDetail(second!.projectKey).ok).toBe(false);
  expect(engine.getSessionByHostId("dsh", "雪山")).toMatchObject({ ok: true, data: { projectId: null } });
});

it("A: one rejected claim rolls back all formal rows and receipts", () => {
  const { db, scan, drafts } = fixture();
  const rows = scan("invalid", [session("a"), session("b")]);
  drafts.updateDrafts({ runId: "invalid", drafts: [rows[0], { ...rows[1], sessions: [session("outside")] }] });
  expect(() => drafts.commit({ runId: "invalid", selectedDraftIds: rows.map(d => d.draftId), attribution: owner }))
    .toThrowError(expect.objectContaining({ code: "SESSION_SCOPE_CHANGED" }));
  expect(db.prepare("SELECT count(*) n FROM sf_projects").get()?.n).toBe(0);
  expect(db.prepare("SELECT count(*) n FROM sf_ob3_commit_items").get()?.n).toBe(0);
});
