import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { createServer } from "node:http";
import { once } from "node:events";
import { zstdCompressSync } from "node:zlib";
import { it, expect, vi, onTestFinished } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { resolveOnboardingScannerPath } from "../src/app/onboarding/scan-service.ts";
import { createOnboardingProjectPort } from "../src/app/onboarding/project-port.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";
import { IngestService } from "../src/app/onboarding/ingest-runner.ts";
import { createFormalIngestPorts } from "../src/app/ingest-batch/formal-ports.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import { OneSelfService, createEvolutionPort, createGrowthSourcePorts, type HomePorts, type ModelInput,
  type ModelPort, type ToolRequest } from "../src/app/one-self/service.ts";
import { registerSample3AllRoutes } from "../src/host/routes/one-self-routes.ts";
import type { WebServerLike } from "../src/host/route-helpers.ts";
import { createCompanionTastePlanner, validateCompanionAutonomyPlanOutput } from "../src/app/companion-autonomy-planner.ts";
import { HomeGrowth } from "../src/app/one-self/growth.ts";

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

it("C: zstd scanner reads session.v4.jsonl.zstd record.id as session identity without sessionId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-w1d-zstd-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const write = (sub: string, id: string) => {
    const subdir = join(dir, sub); mkdirSync(subdir, { recursive: true });
    const lines = [
      JSON.stringify({ type: "session", id, createdAt: "2026-12-25T00:00:00.000Z" }),
      JSON.stringify({ type: "user/message", data: { message: { content: [{ type: "text", text: "帮我核对封面小图" }] } } }),
      JSON.stringify({ type: "assistant/message", data: { message: { content: [{ type: "text", text: "好的，我来看。" }] } } }),
    ];
    writeFileSync(join(subdir, "session.v4.jsonl.zstd"), zstdCompressSync(Buffer.from(lines.join("\n"), "utf8")));
  };
  write("aaa", "session-aaa-1"); write("bbb", "session-bbb-2");
  const mod: any = await import("../src/host/assets/onboarding-scanner.mjs");
  const res = await mod.scanOnboardingSessions(dir, { batchSize: 4 });
  expect(res.totalFiles).toBe(2);
  expect(res.scannedMainCount).toBe(2);
  expect(res.sessions).toHaveLength(2);
  expect(res.sessions.map((s: any) => s.sessionId).sort()).toEqual(["session-aaa-1", "session-bbb-2"]);
  expect(res.sessions.map((s: any) => s.sessionId)).not.toContain("session.v4");
  for (const s of res.sessions) expect(s.excerpt).toContain("帮我核对封面小图");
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
  const ports = createFormalIngestPorts(f.db, f.engine, undefined, f.storage.memoryDb);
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
  // O6: revoking a pending ingestion excerpt withdraws it; it is not a user rejection signal.
  expect(engine.getEvolutionProposal(proposalId!)).toMatchObject({ data: { status: "withdrawn" } });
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

// Use actual incoming HTTP exchanges: a plain object claiming to be an owner cannot mint the route brand.
async function homeHttp(f: ReturnType<typeof fixture>, ports: HomePorts) {
  let handler!: Parameters<WebServerLike["register"]>[0]["handler"];
  const webServer: WebServerLike = { register(r) { handler = r.handler; return () => {}; } };
  const off = registerSample3AllRoutes({ webServer }, { db: f.db, dataDir: f.dir, autoStart: false, ...ports });
  const server = createServer((req, res) => {
    void handler(req, res, { principal: req.headers["x-test-peer"] === "guest" ? { kind: "pet" } : { kind: "owner" } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing local http address");
  onTestFinished(() => { server.close(); server.closeAllConnections(); off(); });
  return async (path: string, body?: object, guest = false) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/superfish/api/v3/home/${path}`, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "content-type": "application/json", "x-test-peer": guest ? "guest" : "owner" },
    });
    return { status: res.status, ...await res.json() as { ok: boolean; data: any; error: { code: string } | null } };
  };
}
const tool: ToolRequest = { tool: "notes.save", target: "候鸟记录", reason: "记录白鹭的数量", args: { count: 17 } };
const askTool: ModelPort = async function* () { yield { type: "tool", request: tool }; };

it("C: formal unconfigured runtime is not preview; real HTTP failure envelopes have no invented reply", async () => {
  const f = fixture();
  const noModel = await homeHttp(f, {});
  for (const [path, body] of [["chat", { message: "新建文件 海报文案.md" }], ["companion-bubble/send", { text: "海报谁在做" }]] as const) {
    expect(await noModel(path, body)).toMatchObject({ status: 503, ok: false, error: { code: "MODEL_NOT_CONFIGURED" } });
  }
  expect(await noModel("producers/generate", { source: "all" })).toMatchObject({ status: 503, ok: false });
  expect((await noModel("chat")).data.messages).toEqual([]);
  const api = await homeHttp(f, { modelPort: async function* ({ message }) {
    if (message === "empty") return;
    if (message === "tool") { yield { type: "tool", request: tool }; yield { type: "tool", request: tool }; return; }
    yield "途中收到的原文"; throw new Error("internal provider details");
  } });
  for (const message of ["partial", "empty", "tool"]) {
    const r = await api("chat", { message });
    expect(r).toMatchObject({ status: 502, ok: false, data: { state: "failed" }, error: { code: "MODEL_TURN_INCOMPLETE" } });
    expect(JSON.stringify(r)).not.toContain("internal provider details");
    const d = await api(`chat/stream?turnId=${r.data.turnId}`);
    expect(d.data).toMatchObject({ delta: message === "partial" ? "途中收到的原文" : "", state: "failed", cardId: null });
  }
  expect(f.db.prepare("SELECT count(*) n FROM sf_os_inline_cards").get()?.n).toBe(0);
});

it("C: real async chunks, cursor replay, history, restart interruption and no temporary DSH session", async () => {
  const f = fixture(), seen: ModelInput[] = [];
  const first = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ports: HomePorts = { modelPort: async function* (input) {
    seen.push(input); yield `首段:${input.message}`;
    if (input.message === "观察") { first.resolve(); await release.promise; }
    yield { type: "text", text: "，白鹭🪶" };
  } };
  const api = await homeHttp(f, ports);
  const a = await api("chat", { message: "观察", stream: true });
  expect(a.data.state).toBe("streaming");
  await first.promise;
  const cursor = `chat/stream?turnId=${a.data.turnId}`;
  const chunk = (await api(cursor)).data;
  expect(chunk).toMatchObject({ state: "streaming", delta: "首段:观察" });
  const other = new OneSelfService({ db: f.db, ...ports });
  expect(other.getChat(a.data.turnId).state).toBe("streaming");
  release.resolve();
  const end = (await api(`${cursor}&after=${chunk.cursor}`)).data;
  expect(end).toMatchObject({ state: "completed", delta: "，白鹭🪶" });
  expect((await api(`${cursor}&after=${end.cursor}`)).data.delta).toBe("");
  // A cursor beyond the text no longer strands the client with 400: return reset + the latest
  // safe full text (Y7 defensive response; the shrinking-text path also uses this shape).
  const overflow = await api(`${cursor}&after=999`);
  expect(overflow).toMatchObject({ status: 200, ok: true, data: { reset: true, after: 0, delta: "首段:观察，白鹭🪶" } });
  expect(overflow.data.cursor).toBe(overflow.data.textLength);
  expect(overflow.data.revision).toBeGreaterThanOrEqual(1);
  const b = await api("chat", { message: "继续" });
  expect(b.data.turns).toHaveLength(2);
  expect(seen[1]?.history).toEqual([{ role: "user", text: "观察" }, { role: "assistant", text: "首段:观察，白鹭🪶" }]);
  await api("companion-bubble/settings", { recordToMemory: false, keepMainChatClean: false });
  expect((await api("companion-bubble/send", { text: "随身问题" })).data).toMatchObject({ reply: "首段:随身问题，白鹭🪶", ephemeral: true, autoMergedToMain: false });
  expect(seen[2]?.surface).toBe("bubble");
  expect((await api("portable-history")).data.total).toBe(0);
  expect(f.db.prepare("SELECT count(*) n FROM sf_sessions").get()?.n).toBe(0);
  const interrupted = new OneSelfService({ db: f.db, modelPort: async function* ({ signal }) {
    await once(signal, "abort"); yield "不应到达";
  } });
  const c = await interrupted.postChat({ message: "停止", stream: true });
  interrupted.dispose();
  expect(other.readStream(c.turnId!)).toMatchObject({ state: "interrupted", delta: "" });
  other.dispose();
});

it("C: approving never runs a tool; restart, single execution, exact arguments, committed side effect and readback", async () => {
  const f = fixture();
  let invocations = 0;
  const api = await homeHttp(f, { modelPort: askTool });
  const next = async () => (await api("chat", { message: "记录观察" })).data.inlineGrantCard.cardId as string;
  const cardId = await next();
  const decide = "chat/inline-decide", run = "chat/inline-execute";
  expect(await api(run, { cardId })).toMatchObject({ status: 409, ok: false });
  expect(await api(decide, { cardId, action: "allow_once", actor: "owner" }, true)).toMatchObject({ status: 403 });
  expect(await api(decide, { cardId, action: "allow_session" })).toMatchObject({ status: 400 });
  const ok = await api(decide, { cardId, action: "allow_once" });
  expect(ok).toMatchObject({ status: 200, data: { status: "approved", receiptId: null } });
  expect(JSON.stringify(ok)).not.toContain("已执行");
  expect(await api(run, { cardId })).toMatchObject({ status: 503, ok: false, error: { code: "TOOL_NOT_CONFIGURED" } });
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const executed = await homeHttp(f, { modelPort: askTool, toolExecutePort: async input => {
    invocations++; started.resolve(); await finish.promise;
    if (JSON.stringify(input.request) !== JSON.stringify(tool) || input.owner.actor !== "owner") return { ok: false };
    const r = f.engine.createVaultDoc({ relPath: "记录/候鸟.md", content: `白鹭：${input.request.args.count}`, actorId: input.owner.actor, aiVisible: false });
    return r.ok ? { ok: true, receiptId: r.data.docId } : { ok: false };
  } });
  expect(await executed(run, { cardId }, true)).toMatchObject({ status: 403 });
  expect(invocations).toBe(0);
  const pending = executed(run, { cardId, args: { count: 99 } });
  await started.promise;
  expect((await api(`chat?turnId=${ok.data.turnId}`)).data.inlineGrantCard.status).toBe("executing");
  expect(await executed(run, { cardId })).toMatchObject({ status: 409 });
  finish.resolve();
  const result = await pending;
  expect(result).toMatchObject({ ok: true, data: { status: "executed", receiptId: expect.any(String) } });
  expect(f.engine.getVaultDocDetail(result.data.receiptId)).toMatchObject({ ok: true, data: { body: "白鹭：17" } });
  expect((await api(`chat?turnId=${ok.data.turnId}`)).data.inlineGrantCard.receiptId).toBe(result.data.receiptId);
  expect(f.db.prepare("SELECT action,actor,on_behalf_of,recorded_by,delegation_ref FROM sf_os_audit_log WHERE target_id=? ORDER BY rowid").all(cardId))
    .toMatchObject(["allow_once", "executed"].map(action => ({ action, actor: "owner", on_behalf_of: "human:owner", recorded_by: "panel:http", delegation_ref: expect.any(String) })));
  expect(await executed(run, { cardId })).toMatchObject({ status: 409 });
  const rejected = await next();
  expect((await executed(decide, { cardId: rejected, action: "deny" })).data.status).toBe("denied");
  expect(await executed(run, { cardId: rejected })).toMatchObject({ status: 409 });
  const changed = await next();
  await executed(decide, { cardId: changed, action: "allow_once" });
  f.db.prepare("UPDATE sf_os_inline_cards SET target_name='其他' WHERE card_id=?").run(changed);
  expect(await executed(run, { cardId: changed })).toMatchObject({ status: 409, error: { code: "TOOL_REQUEST_CHANGED" } });
  expect(invocations).toBe(1);
});

it("C: exceptions, negative and missing receipts are not successful and cannot be replayed", async () => {
  const f = fixture(); let count = 0;
  const api = await homeHttp(f, { modelPort: askTool, toolExecutePort: () => {
    if (++count === 1) throw new Error("private adapter diagnostic");
    return count === 2 ? { ok: true } : { ok: false, receiptId: "not-completed" };
  } });
  for (let i = 1; i <= 3; i++) {
    const cardId = (await api("chat", { message: `第${i}轮` })).data.inlineGrantCard.cardId;
    expect((await api("chat/inline-decide", { cardId, action: "allow_once" })).data.status).toBe("approved");
    expect(count).toBe(i - 1);
    const result = await api("chat/inline-execute", { cardId });
    expect(result).toMatchObject({ status: 502, ok: false, data: { status: "failed", receiptId: null } });
    expect(JSON.stringify(result)).not.toMatch(/已执行|private adapter diagnostic/);
    expect((await api("chat/inline-execute", { cardId })).status).toBe(409);
  }
  expect(count).toBe(3);
});

it("C: three distinct authorised sources write proposed-only formal admissions, gated edits and replay across mounts", async () => {
  const f = fixture(), seen: ModelInput[] = [];
  const evolutionPort = createEvolutionPort(f.engine);
  const doc = f.engine.createVaultDoc({ relPath: "观测.md", content: "# 观测\n同一地点的观测需记录潮位并对齐时间。", actorId: "owner", aiVisible: true });
  if (!doc.ok) throw new Error(doc.code);
  const hidden = f.engine.createVaultDoc({ relPath: "内部.md", content: "不可作为证据的隐藏正文。", actorId: "owner", aiVisible: false });
  if (!hidden.ok) throw new Error(hidden.code);
  const corpus = "以后对比照片时请同时给我看小图与原图。";
  const project = "退回的封面需要重新核对缩略图下的文字对比度。";
  const growthSources = createGrowthSourcePorts({
    readCorpusSegmentWithContext: (id, volumeId) => ({ ok: true, data: {
      privacyTier: id === 2 ? "owner_private" : "project_shared", segment: { volumeId, segmentId: id,
        pointer: `corpus:${id}`, text: corpus, recordKind: "dialogue", role: id === 3 ? "assistant" : "user", redactedCount: 0, shadowed: false },
    } } as never),
    getVaultDocDetail: id => f.engine.getVaultDocDetail(id),
    getProjectDetail: () => ({ ok: true, data: { project: { name: "封面" }, krDeliveries: ["submitted", "rejected"].map(lifecycle => ({
      deliveryId: lifecycle, lifecycle, projectId: "p1", decidedAt: "2026-12-25", decidedBy: "owner", decisionNote: project, evidenceChanged: false,
    })) } } as never),
  }, { corpus: () => [1, 2, 3].map(segmentId => ({ volumeId: "v", segmentId })), knowledge: () => [doc.data.docId, hidden.data.docId], projects: () => ["p1"] });
  const api = await homeHttp(f, { growthSources, evolutionPort, modelPort: async function* (i) { seen.push(i); yield "已看到"; } });
  const request = { source: "all", quote: "不可代替原文" };
  expect((await api("producers/generate", request, true)).status).toBe(403);
  expect((await api("producers")).data.items).toEqual([]);
  const generated = await api("producers/generate", request);
  expect(generated.ok).toBe(true);
  const { corpusReflection, knowledgeDistillation, projectReview } = generated.data;
  const proposals = [...corpusReflection, ...knowledgeDistillation, ...projectReview];
  expect(proposals.map(p => [p.kind, p.evidenceQuote])).toEqual([["corpus_reflection", corpus],
    ["knowledge_distillation", "同一地点的观测需记录潮位并对齐时间。"], ["project_review", project]]);
  for (const p of proposals) {
    expect(f.engine.getEvolutionProposal(p.proposalId)).toMatchObject({ ok: true, data: { proposedBy: "worker:one-self",
      status: "proposed", publishedEntryId: null, body: p.habitText, tags: expect.arrayContaining([p.kind]) } });
  }
  const second = new OneSelfService({ db: f.db, growthSources, evolutionPort });
  expect(second.generateAllSources()).toEqual(generated.data);
  expect(second.listProposals().items).toHaveLength(3);
  expect(second.getChat().messages).toEqual([]);
  const proposalId = proposals[0].proposalId;
  expect(() => second.decideProposal(proposalId, "adopt", undefined, owner)).toThrowError(expect.objectContaining({ status: 403 }));
  expect(evolutionPort.decide(proposalId, "adopt", owner)).toBe(false);
  const edit = { proposalId, action: "edit_adopt", editedText: "对照时请把原图和缩略图并排展示。" };
  expect((await api("producers/decide", edit, true)).status).toBe(403);
  await api("chat", { message: "对照前" });
  expect(seen[0]?.preferences).toEqual([]);
  expect(await api("producers/decide", edit)).toMatchObject({ ok: true, data: { status: "adopted", habitText: edit.editedText } });
  expect(await api("producers/decide", edit)).toMatchObject({ status: 409 });
  expect(await api("producers/decide", { proposalId: proposals[1].proposalId, action: "reject" })).toMatchObject({ data: { status: "rejected" } });
  await api("chat", { message: "对照后" });
  expect(seen[1]?.preferences).toEqual([edit.editedText]);
  const adopted = f.engine.getEvolutionProposal(proposalId);
  if (!adopted.ok) throw new Error(adopted.code);
  expect(f.engine.getMemoryDetail(adopted.data.publishedEntryId!)).toMatchObject({ data: { body: edit.editedText, status: "active" } });
  second.dispose();
});

it("C: planner proposes only with persisted evidence, never turns temporary corrections into permanent memory", async () => {
  const f = fixture(), evolutionPort = createEvolutionPort(f.engine);
  const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort });
  const t = await svc.postChat({ message: "这次先改成大图，以后不用记" });
  expect(t.proposalId).toBeUndefined();
  expect(svc.periodicReview(t.messages[0]!.messageId)).toBeNull();
  const later = await svc.postChat({ message: "封面小字太多，缩略图不够清楚" });
  expect(later.proposalId).toBeUndefined();
  expect(svc.listProposals().items).toEqual([]);
  const chat = await svc.postChat({ message: "我刚才想到以后可能会换风格" });
  expect(chat.proposalId).toBeUndefined();
  const transientChat = await svc.postChat({ message: "我们以后再看吧，先不用记" });
  expect(transientChat.proposalId).toBeUndefined();
  const id = later.messages.at(-2)!.messageId;
  expect(() => svc.reflect({ messageId: id, quote: "这不是原话" })).toThrowError(expect.objectContaining({ code: "EVIDENCE_QUOTE_MISMATCH" }));
  const input = { candidateId: "a", contractId: "b", contractVersion: 1, sourceSeqFrom: 1, sourceSeqTo: 2, now: new Date().toISOString(),
    sourceRefs: [{ kind: "home_message", id, revision: 1 }], allowedActions: [], allowedTargets: [], allowedCapabilityIds: [],
    allowInScopeExtra: false, allowOriginalContinue: false };
  const plan = await createCompanionTastePlanner(svc).plan(input);
  expect(validateCompanionAutonomyPlanOutput(plan, input).ok).toBe(true);
  expect(plan).toMatchObject({ classification: "needs_owner", nextAction: null });
  expect(svc.listProposals().items).toEqual([expect.objectContaining({ kind: "periodic", status: "proposed" })]);
  const taught = await svc.postChat({ message: "以后先给出两张封面在手机上的实拍对比。" });
  expect(taught.proposal?.status).toBe("proposed");
  expect(svc.listProposals().items.find(p => p.proposalId === taught.proposalId)).toMatchObject({ kind: "teaching", status: "proposed" });
  expect(f.engine.getEvolutionProposal(taught.proposalId!)).toMatchObject({ data: { publishedEntryId: null } });
  const missing = new OneSelfService({ db: f.db, modelPort: askTool });
  expect(await missing.postChat({ message: "以后画面请更安静一些。" })).toMatchObject({ growthError: "EVOLUTION_UNAVAILABLE" });
  const invalid = new OneSelfService({ db: f.db, evolutionPort: { ...evolutionPort, propose: () => ({ status: "proposed", proposalId: "absent" }) },
    growthSources: { projectReview: () => [{ messageId: "d", quote: "应包含尺寸对照", habit: "留意尺寸" }] } });
  expect(() => invalid.generateFromProjectReview()).toThrowError(expect.objectContaining({ code: "EVOLUTION_UNAVAILABLE" }));
  expect(svc.listProposals().items).toHaveLength(2);
  svc.dispose(); missing.dispose(); invalid.dispose();
});

it("C: explicit teaching gate ignores questions and colloquial phrases, accepts clear instructions", async () => {
  const f = fixture(), evolutionPort = createEvolutionPort(f.engine);
  const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort });
  for (const message of ["以后再说吧", "下次再说", "下次注意", "禁止停车", "必须这样吗？", "必须这样吗"]) {
    expect((await svc.postChat({ message })).proposalId).toBeUndefined();
  }
  expect(svc.listProposals().items).toEqual([]);
  for (const message of ["以后请先给我看小图对照。", "请记住我喜欢简洁。", "务必先核对数据。", "以后每次都先给结论。"]) {
    expect((await svc.postChat({ message })).proposal?.status).toBe("proposed");
  }
  expect(svc.listProposals().items).toHaveLength(4);
  svc.dispose();
});

it("C: turn evidenceProvider only proposes with a source-bound verbatim quote", async () => {
  const f = fixture(), evolutionPort = createEvolutionPort(f.engine);
  const latest = () => f.db.prepare("SELECT message_id FROM sf_os_main_messages WHERE role='user' ORDER BY seq DESC LIMIT 1").get() as { message_id: string };
  const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort,
    growthSources: { evidenceProvider: (mode) => mode !== "turn" ? [] :
      [{ messageId: String(latest().message_id), quote: "封面小图", habit: "留意封面小图" }] } });
  const ok = await svc.postChat({ message: "这一版把封面小图放大一点看看" });
  expect(ok.proposal?.status).toBe("proposed");
  expect(ok.proposal?.kind).toBe("reflection");
  expect(ok.proposal?.evidenceQuote).toBe("封面小图");
  const wrong = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort,
    growthSources: { evidenceProvider: () => [{ messageId: String(latest().message_id), quote: "从未说过的原话", habit: "x" }] } });
  expect((await wrong.postChat({ message: "普通闲聊一句" })).proposalId).toBeUndefined();
  const none = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort });
  expect((await none.postChat({ message: "普通闲聊一句" })).proposalId).toBeUndefined();
  svc.dispose(); wrong.dispose(); none.dispose();
});


it("W1D corpusSelection defaults missing volumeId to hot and rejects malformed rows with 400 not TypeError", () => {
  const f = fixture();
  const seenVols: string[] = [];
  const makeEngine = () => ({
    readCorpusSegmentWithContext: (id: number, volumeId: string) => ({ ok: true as const, data: {
      privacyTier: "project_shared", segment: { volumeId, segmentId: id, pointer: `c:${id}`, text: "以后先看小图对照。", recordKind: "dialogue", role: "user", redactedCount: 0, shadowed: false },
    } } as never),
    getVaultDocDetail: (id: string) => f.engine.getVaultDocDetail(id),
    getProjectDetail: (id: string) => f.engine.getProjectDetail(id),
  });
  seenVols.length = 0;
  const okPorts = createGrowthSourcePorts({
    ...makeEngine(),
    readCorpusSegmentWithContext: (id: number, volumeId: string) => { seenVols.push(volumeId); return makeEngine().readCorpusSegmentWithContext(id, volumeId); },
  } as never, { corpus: () => [{ volumeId: undefined as unknown as string, segmentId: 7 }], knowledge: () => [], projects: () => [] });
  const out = okPorts.corpusReflection();
  expect(out).toHaveLength(1);
  expect(seenVols).toEqual(["hot"]);

  for (const bad of [{ volumeId: "   ", segmentId: 1 }, { volumeId: "hot", segmentId: 0 }, { volumeId: "hot", segmentId: 1.5 }]) {
    const badPorts = createGrowthSourcePorts(makeEngine() as never, { corpus: () => [bad] as never, knowledge: () => [], projects: () => [] });
    expect(() => badPorts.corpusReflection()).toThrowError(expect.objectContaining({ code: "GROWTH_SOURCE_INVALID", status: 400 }));
  }
});

it("W1D HomeGrowth.decide recovers a rolled-back local mirror write idempotently without re-deciding formal port", async () => {
  const f = fixture();
  const evolutionPort = createEvolutionPort(f.engine);
  const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort });
  const p1 = await svc.postChat({ message: "以后请先给我两张封面的对比图。" });
  const p2 = await svc.postChat({ message: "以后请先给我列大纲。" });
  expect(p1.proposalId && p2.proposalId).toBeTruthy();

  let failNextLocal = false;
  const realDb = f.db;
  const dbProxy = new Proxy(realDb, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (failNextLocal && sql.includes("UPDATE sf_os_proposals SET status=")) {
            return new Proxy(stmt as object, {
              get(st, k) {
                if (k === "run") return (...args: unknown[]) => { failNextLocal = false; throw new Error("simulated local write failure"); };
                const v = Reflect.get(st, k); return typeof v === "function" ? v.bind(st) : v;
              },
            });
          }
          return stmt;
        };
      }
      const v = Reflect.get(target, prop); return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const realDecide = evolutionPort.decide.bind(evolutionPort);
  const portSpy = { ...evolutionPort, decide: vi.fn(realDecide) };
  const hg = new HomeGrowth(dbProxy as never, () => new Date().toISOString(), portSpy, {}, a => a?.actor === "owner");

  // Case 1: adopt formal succeeded, local mirror tx failed -> retry completes locally without second port.decide
  failNextLocal = true;
  expect(() => hg.decide(p1.proposalId!, "adopt", undefined, owner)).toThrow("simulated local write failure");
  expect(hg.get(p1.proposalId!)?.status).toBe("adopted");
  expect(realDb.prepare("SELECT status FROM sf_os_proposals WHERE proposal_id=?").get(p1.proposalId!)?.status).toBe("proposed");
  expect(portSpy.decide).toHaveBeenCalledTimes(1);

  const repaired = hg.decide(p1.proposalId!, "adopt", undefined, owner);
  expect(repaired.status).toBe("adopted");
  expect(repaired.decidedAt).toBeTruthy();
  expect(portSpy.decide).toHaveBeenCalledTimes(1);
  expect(realDb.prepare("SELECT count(*) n FROM sf_os_audit_log WHERE category='home_producer_decide' AND target_id=?").get(p1.proposalId!)?.n).toBe(1);
  expect(() => hg.decide(p1.proposalId!, "adopt", undefined, owner)).toThrowError(expect.objectContaining({ code: "PROPOSAL_ALREADY_DECIDED", status: 409 }));

  // Case 2: reject partial failure -> wrong action retry refused, matching reject retry succeeds
  failNextLocal = true;
  expect(() => hg.decide(p2.proposalId!, "reject", undefined, owner)).toThrow("simulated local write failure");
  expect(() => hg.decide(p2.proposalId!, "adopt", undefined, owner)).toThrowError(expect.objectContaining({ code: "PROPOSAL_ALREADY_DECIDED" }));
  const repairedReject = hg.decide(p2.proposalId!, "reject", undefined, owner);
  expect(repairedReject.status).toBe("rejected");
  expect(portSpy.decide).toHaveBeenCalledTimes(2);
  expect(realDb.prepare("SELECT count(*) n FROM sf_os_audit_log WHERE category='home_producer_decide' AND target_id=?").get(p2.proposalId!)?.n).toBe(1);
  svc.dispose();
});

it("W1D drafts saveDrafts transactional safety, self-merge guard and synthetic commit idempotent replay", () => {
  const { db, drafts } = fixture();
  db.prepare("INSERT INTO sf_ob3_scan_runs (run_id, mode, state, sessions_json, created_at, updated_at) VALUES ('syn-t', 'synthetic', 'done', '[]', '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')").run();
  const mk = (draftId: string, name: string) => ({ draftId, name, goalText: "目标", selected: true, worklines: [{ id: draftId + "_w", name: "线" }], recommendedBots: [], sessions: [{ sessionId: "s-" + draftId, title: "会话", selected: true }] });
  drafts.updateDrafts({ runId: "syn-t", drafts: [mk("d1", "项目一"), mk("d2", "项目二")] });

  // Duplicate draftId causes INSERT failure -> transaction must roll back DELETE and keep original drafts intact
  expect(() => drafts.updateDrafts({ runId: "syn-t", drafts: [mk("dup", "坏1"), mk("dup", "坏2")] })).toThrow();
  expect(drafts.listDrafts("syn-t").map(d => d.draftId)).toEqual(["d1", "d2"]);

  // Self-merge refused and does not delete draft
  expect(() => drafts.mergeDrafts("d1", "d1")).toThrowError(expect.objectContaining({ code: "DRAFT_MERGE_SAME_ID", status: 400 }));
  expect(drafts.listDrafts("syn-t")).toHaveLength(2);

  // Synthetic commit deterministic idempotency across fresh service instances; conflicting selection refused
  const r1 = drafts.commit({ runId: "syn-t", selectedDraftIds: ["d1"], attribution: owner });
  const r2 = new OnboardingDraftService({ db }).commit({ runId: "syn-t", selectedDraftIds: ["d1"], attribution: owner });
  expect(r2).toEqual(r1);
  expect(Number(db.prepare("SELECT count(*) n FROM sf_ob3_created_projects WHERE batch_id=?").get(r1.batchId)?.n)).toBe(1);
  expect(() => drafts.commit({ runId: "syn-t", selectedDraftIds: ["d2"], attribution: owner })).toThrowError(expect.objectContaining({ code: "BATCH_ALREADY_CONFIRMED", status: 409 }));

  const rb = drafts.rollback(r1.batchId, owner, true);
  expect(rb.rolledBack).toBe(true);
  expect(Number(db.prepare("SELECT count(*) n FROM sf_ob3_created_projects WHERE batch_id=?").get(r1.batchId)?.n)).toBe(0);
});

it("W1D companion bubble auto-merge marks source rows merged and explicit empty messageIds never merges all", async () => {
  const f = fixture();
  const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "收到"; }, preview: true });
  svc.setBubbleSettings({ keepMainChatClean: false, recordToMemory: true });
  const first = await svc.sendCompanionBubble("随手记一句灵感");
  expect(first.autoMergedToMain).toBe(true);
  expect(first.message?.mergedToMain).toBe(true);
  expect(svc.getPortableHistory().items.every(m => m.mergedToMain)).toBe(true);
  // All rows already merged -> manual merge has nothing left (no duplicate merge into main)
  expect(() => svc.mergePortableToMain()).toThrowError(expect.objectContaining({ code: "PORTABLE_MERGE_EMPTY" }));

  // Now non-clean-keeping disabled: new bubble stays unmerged; explicit messageIds: [] must NOT merge all
  svc.setBubbleSettings({ keepMainChatClean: true, recordToMemory: true });
  await svc.sendCompanionBubble("第二条不自动并入");
  const beforeCount = Number(f.db.prepare("SELECT count(*) n FROM sf_os_main_messages WHERE kind='portable_summary' OR kind='portable_auto_merge'").get()?.n);
  expect(() => svc.mergePortableToMain({ messageIds: [] })).toThrowError(expect.objectContaining({ code: "PORTABLE_MERGE_EMPTY" }));
  expect(() => svc.mergePortableToMain({ messageIds: ["does-not-exist"] })).toThrowError(expect.objectContaining({ code: "PORTABLE_MERGE_EMPTY" }));
  const afterCount = Number(f.db.prepare("SELECT count(*) n FROM sf_os_main_messages WHERE kind='portable_summary' OR kind='portable_auto_merge'").get()?.n);
  expect(afterCount).toBe(beforeCount);
  // Omitted messageIds still merges all unmerged explicitly
  const merged = svc.mergePortableToMain();
  expect(merged.merged).toBe(true);
  expect(merged.mergedCount).toBeGreaterThanOrEqual(2);
  svc.dispose();
});

it("W1D mid-create failure rolls back already-created engine projects when second draft hits assigned session inside create", () => {
  const f = fixture();
  const projectPort = createOnboardingProjectPort(f.engine);
  const drafts = new OnboardingDraftService({ db: f.db, projectPort });

  const foreign = f.engine.createProject({ key: "foreign-proj", name: "已有正式项目", type: "mixed" }, "owner");
  if (!foreign.ok) throw new Error(foreign.code);
  const up = f.engine.upsertSession({ host: "dsh", sessionId: "taken-sess", status: "idle", title: "已占用会话", skipAutoMatch: true });
  if (!up.ok) throw new Error("upsertSession failed " + (up as { code?: string }).code);
  const takenUid = (up.data as { sessionUid: string }).sessionUid;
  const claim = f.engine.claimSessionToProject(takenUid, (foreign.data as { projectId: string }).projectId, null, "owner");
  if (!claim.ok) throw new Error("claim failed " + claim.code);

  f.db.prepare("INSERT INTO sf_ob3_scan_runs (run_id, mode, state, sessions_json, created_at, updated_at) VALUES ('midfail', 'real_local_free', 'done', ?, '2026-12-27T00:00:00Z', '2026-12-27T00:00:00Z')")
    .run(JSON.stringify([session("free-sess"), session("taken-sess")]));
  drafts.updateDrafts({
    runId: "midfail",
    drafts: [
      { draftId: "dA", name: "第一个新项目", goalText: "", selected: true, worklines: [{ id: "wA", name: "主线" }], recommendedBots: [], sessions: [{ sessionId: "free-sess", title: "自由会话", selected: true }] },
      { draftId: "dB", name: "第二个中途失败项目", goalText: "", selected: true, worklines: [{ id: "wB", name: "主线" }], recommendedBots: [], sessions: [{ sessionId: "taken-sess", title: "已占用会话", selected: true }] },
    ],
  });

  const beforeProjects = Number(f.db.prepare("SELECT count(*) n FROM sf_projects").get()?.n);
  expect(beforeProjects).toBe(1);
  expect(() => drafts.commit({ runId: "midfail", selectedDraftIds: ["dA", "dB"], attribution: owner }))
    .toThrowError(expect.objectContaining({ code: "SESSION_ALREADY_ASSIGNED", status: 409 }));

  // Both project A (fully created & session claimed) and partial project B must be rolled back via savepoints
  expect(Number(f.db.prepare("SELECT count(*) n FROM sf_projects").get()?.n)).toBe(1);
  expect(Number(f.db.prepare("SELECT count(*) n FROM sf_ob3_commit_items").get()?.n)).toBe(0);
  expect(Number(f.db.prepare("SELECT count(*) n FROM sf_ob3_commit_batches").get()?.n)).toBe(0);
  const freeSess = f.engine.getSessionByHostId("dsh", "free-sess");
  expect(!freeSess.ok || !freeSess.data || !freeSess.data.projectId).toBe(true);
  const takenAfter = f.engine.getSessionByHostId("dsh", "taken-sess");
  expect(Boolean(takenAfter.ok && takenAfter.data && takenAfter.data.projectId === (foreign.data as { projectId: string }).projectId)).toBe(true);
});
