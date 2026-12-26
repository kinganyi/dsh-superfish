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
import { IngestService } from "../src/app/onboarding/ingest-runner.ts";
import { createFormalIngestPorts } from "../src/app/ingest-batch/formal-ports.ts";
import { sha256Hex } from "../src/domain/hashing.ts";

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

function directory() {
  const f = fixture(), root = join(f.dir, "鸟类调查");
  mkdirSync(root);
  writeFileSync(join(root, "observations.md"), "# 迁徙观察\n在湿地每周记录一次白鹭的出现时间和数量。\n复核比对相同潮位。");
  writeFileSync(join(root, "empty.txt"), "");
  const opts = { db: f.db, dataDir: f.dir, directoryHandles: new Map([["grant", root]]) };
  const ports = createFormalIngestPorts(f.db, f.engine);
  const ingest = new IngestService({ ...opts, ingestPorts: ports });
  expect(() => ingest.previewDirectory({ directoryName: root })).toThrowError(expect.objectContaining({ status: 403 }));
  const start = () => ingest.startRun({ clientRequestId: "same", directoryName: "grant" });
  const run = String(start().runId);
  expect(start().runId).toBe(run);
  ingest.step(run, 5);
  const state = ingest.getStatus(run) as any;
  expect(state.notesPreview).toEqual([expect.objectContaining({ title: "迁徙观察", sourceFile: "observations.md" })]);
  expect(state.memoryPreview[0]).toMatchObject({ sourceFile: "observations.md", text: expect.stringContaining("白鹭") });
  const notes = [state.notesPreview[0].id], mems = [state.memoryPreview[0].id];
  const refs = () => f.db.prepare("SELECT * FROM sf_ingest_commit_ledger WHERE run_id=? ORDER BY id").all(run);
  return { ...f, ingest, opts, ports, run, notes, mems, refs };
}

it("B: failure details, retry only unwritten items, formal readback, replay and revoke across instances", async () => {
  const { db, engine, ingest, opts, ports, run, notes, mems, refs } = directory();
  const none = new IngestService(opts);
  expect(await none.confirm(run, notes, mems, owner)).toMatchObject({ ok: false, importedDocsCount: 0,
    missingPorts: ["commitMaterial", "vaultMeta", "commitMemory"], failedCandidateIds: [...notes, ...mems] });
  const partial = new IngestService({ ...opts, ingestPorts: { ...ports, commitMemory: undefined } });
  expect(await partial.confirm(run, notes, mems, owner)).toMatchObject({ ok: false, importedDocsCount: 1, failedCandidateIds: mems });
  expect(await ingest.confirm(run, notes, mems, owner)).toMatchObject({ ok: true, importedDocsCount: 1, importedMemoryCount: 1 });
  expect(await ingest.confirm(run, notes, mems, owner)).toMatchObject({ ok: true, importedDocsCount: 1 });
  expect(refs()).toHaveLength(2);
  const [docId, proposalId] = refs().map(r => String(r.committed_ref_id));
  const d = engine.getVaultDocDetail(docId!);
  if (!d.ok) throw new Error(d.code);
  expect(d.data.body).toContain("复核比对相同潮位");
  expect(db.prepare("SELECT * FROM sf_vault_doc_meta WHERE doc_id=?").get(docId!)).toMatchObject({
    analyzed_batch_id: `k8:sha256:${sha256Hex(d.data.body)}`, summary: expect.stringContaining("白鹭") });
  expect(ports.vaultMeta!.invalidateChanged()).toBe(0);
  expect(engine.getEvolutionProposal(proposalId!)).toMatchObject({ data: { status: "proposed", publishedEntryId: null } });
  expect(db.prepare("SELECT count(*) n FROM sf_ob3_ingested_docs").get()?.n).toBe(0);
  expect(await ingest.rollback(run, owner)).toMatchObject({ ok: true, revokedDocsCount: 1, revokedMemoryCount: 1 });
  expect(engine.getVaultDocDetail(docId!).ok).toBe(false);
  expect(engine.getEvolutionProposal(proposalId!)).toMatchObject({ data: { status: "rejected" } });
  expect(db.prepare("SELECT count(*) n FROM sf_vault_doc_meta").get()?.n).toBe(0);
  expect(refs().every(r => !!r.revoked_at)).toBe(true);
});

it("B: changed body invalidates analysis, protects manual edits; explicit empty selection skips", async () => {
  const { db, ingest, engine, run, notes, refs } = directory();
  await ingest.confirm(run, notes, [], owner);
  const r = refs()[0]!;
  const id = String(r.committed_ref_id);
  expect(engine.updateVaultDocContent(id, { baseSha256: String(r.content_sha256), mode: "source", content: "手改保留" }, "owner").ok).toBe(true);
  expect(db.prepare("SELECT * FROM sf_vault_doc_meta WHERE doc_id=?").get(id)).toBeUndefined();
  expect(await ingest.rollback(run, owner)).toMatchObject({ revokedDocsCount: 0, outcomes: [{ retainedByManualEdit: [id] }] });
  expect(engine.getVaultDocDetail(id)).toMatchObject({ data: { body: expect.stringContaining("手改保留") } });
  const other = String(ingest.startRun({ directoryName: "grant" }).runId);
  ingest.step(other, 5);
  expect(await ingest.confirm(other, [], [], owner)).toMatchObject({ ok: true, status: "completed", importedDocsCount: 0 });
});

it("B: metadata failure is visible; a retry indexes the same document without a second write", async () => {
  const { db, opts, ports, run, notes, refs, ingest } = directory();
  const partial = new IngestService({ ...opts, ingestPorts: { ...ports, vaultMeta: { ...ports.vaultMeta!, prefill: () => false } } });
  expect(await partial.confirm(run, notes, [], owner)).toMatchObject({ ok: false, code: "VAULT_META_INCOMPLETE" });
  const id = refs()[0]!.committed_ref_id;
  expect(await ingest.confirm(run, notes, [], owner)).toMatchObject({ ok: true, importedDocsCount: 1 });
  expect(refs()).toHaveLength(1);
  expect(db.prepare("SELECT doc_id FROM sf_vault_doc_meta").get()?.doc_id).toBe(id);
});
