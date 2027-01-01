import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../src/domain/hashing.ts";
import type { MemoryIntakePreview, MemoryIntakeRunStatus } from "../../src/app/onboarding/memory-intake/index.ts";
import {
  callRoute,
  createFixture,
  createIntakeService,
  dataOf,
  errorCodeOf,
  httpJson,
  runCleanups,
  startHttpServer,
  startRun,
  waitStatus,
} from "./helpers.ts";

afterEach(() => runCleanups());

const ARTICLE = [
  "# 装修总则",
  "",
  "装修前要先确定预算与工期，再谈风格和材料。预算要留出至少一成的机动空间，避免中途增项失控。",
  "",
  "水电改造属于隐蔽工程，验收合格后才能封槽。每一处插座和开关的位置都要在施工图上确认清楚，并保留变更记录。",
  "",
].join("\n");

const CHAT = [
  "我：报价三万五能包水电吗，参考 article.md 里写的",
  "助手：可以，但要确认增项",
  "我：那主材我自己买",
  "助手：好，记下来",
  "",
].join("\n");

const BIG = "a".repeat(520 * 1024);

function fullFiles(): Record<string, string> {
  return {
    "article.md": ARTICLE,
    "chat.txt": CHAT,
    "sub/copy.md": ARTICLE,
    ".env": "SECRET=1",
    "big.txt": BIG,
    "image.png": "PNGDATA",
    "broken.json": "{ not valid json",
    "misc.txt": 'password = "abc12345"\nAuthorization: Bearer abcdef123456\n',
  };
}

function vaultDocs(f: ReturnType<typeof createFixture>, engine: typeof f.engine = f.engine) {
  const listed = engine.listVaultDocs({ limit: 1000 });
  if (!listed.ok) throw new Error("vault list failed");
  return listed.data.filter((d) => d.relPath.startsWith("导入记忆/"));
}

describe("onboarding memory intake — grants, zero side effects, and full flow", () => {
  it("rejects raw paths and scans / calls models only after the explicit start click", async () => {
    const f = createFixture({ files: fullFiles() });
    const rowCount = () => Number((f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_ingest_runs").get() as { n?: unknown }).n ?? 0);

    expect(rowCount()).toBe(0);
    expect(f.modelCalls).toEqual([]);

    // Raw absolute path is never a grant: preview/start both reject it.
    const rawPreview = await callRoute(f, "POST", "/onboarding/phase1/memory/preview", { directoryName: f.root });
    expect(rawPreview.status).toBe(403);
    expect(errorCodeOf(rawPreview)).toBe("DIRECTORY_NOT_AUTHORIZED");
    const rawStart = await startRun(f, { allowAiAnalysis: true, clientRequestId: "raw-1", directoryName: f.root });
    expect(rawStart.status).toBe(403);
    expect(errorCodeOf(rawStart)).toBe("DIRECTORY_NOT_AUTHORIZED");
    expect(rowCount()).toBe(0);
    expect(f.modelCalls).toEqual([]);

    // Local-only preview reads the folder, calls no model, writes no run.
    const preview = await callRoute(f, "POST", "/v3/onboarding/phase1/memory/preview", { directoryName: f.handle });
    expect(preview.status).toBe(200);
    const pv = dataOf<MemoryIntakePreview>(preview);
    expect(pv.totalFiles).toBe(8);
    expect(pv.candidates).toBe(2);
    expect(pv.duplicate).toBe(1);
    expect(pv.skipped).toBe(5);
    expect(pv.skipSummary.map((s) => s.category).sort()).toEqual(["blacklist", "duplicate", "large", "sensitive", "unparseable", "unsupported"]);
    expect(f.modelCalls).toEqual([]);
    expect(rowCount()).toBe(0);

    // Picking with a raw path in the body is rejected and never reaches any grant.
    const handlesBefore = f.grants.handles.size;
    const rawPick = await callRoute(f, "POST", "/onboarding/phase1/memory/directory/pick", { path: f.root });
    expect(rawPick.status).toBe(400);
    expect(errorCodeOf(rawPick)).toBe("RAW_PATH_NOT_ACCEPTED");
    expect(f.grants.handles.size).toBe(handlesBefore);

    // Non-owner is denied on every endpoint.
    const denied = await callRoute(f, "GET", "/onboarding/phase1/memory/runs/latest", undefined, false);
    expect(denied.status).toBe(403);
    expect(errorCodeOf(denied)).toBe("OWNER_REQUIRED");

    const bogus = await callRoute(f, "GET", "/onboarding/phase1/memory/runs/status?runId=ing_not_ours");
    expect(bogus.status).toBe(404);
  });

  it("writes article original + messy AI summary&original, dedupes, and keeps real graph/memory/analysis evidence", async () => {
    const f = createFixture({
      files: fullFiles(),
      model: { presets: { "chat.txt": { summary: "聊了装修报价与主材自购的安排", tags: ["装修", "报价"], relations: ["article.md", "不存在的资料"] } } },
    });
    const started = await startRun(f, { allowAiAnalysis: true, clientRequestId: "req-1" });
    expect(started.status).toBe(200);
    const runId = dataOf<MemoryIntakeRunStatus>(started).runId;
    expect(runId).toMatch(/^mi_/);
    // Only the two candidates ever reach the model; skipped files never do.
    const ready = await waitStatus(f, runId, ["ready_for_confirm"]);
    expect([...f.modelCalls].sort()).toEqual(["article.md", "chat.txt"]);
    expect(ready.counts.candidates).toBe(2);
    expect(ready.counts.ready).toBe(2);
    expect(ready.counts.added).toBe(0);
    expect(ready.counts.duplicate).toBe(1);
    expect(ready.counts.skipped).toBe(5);
    expect(ready.counts.failed).toBe(0);
    expect(ready.skipSummary.map((s) => s.category).sort()).toEqual(["blacklist", "duplicate", "large", "sensitive", "unparseable", "unsupported"]);
    expect(ready.skipped.find((s) => s.category === "duplicate")?.duplicateOf).toBe("article.md");

    const article = ready.items.find((i) => i.relPath === "article.md")!;
    const chat = ready.items.find((i) => i.relPath === "chat.txt")!;
    expect(article.kind).toBe("article");
    expect(article.summaryStatus).toBe("ai");
    expect(article.summary).toContain("AI 摘要");
    expect(article.tags).toContain("装修资料");
    expect(chat.kind).toBe("messy");
    expect(chat.summaryStatus).toBe("ai");
    expect(chat.summary).toBe("聊了装修报价与主材自购的安排");
    expect(chat.tags).toEqual(expect.arrayContaining(["装修", "报价"]));
    expect(chat.uncertainRelations.some((r) => r.includes("不存在的资料") && r.includes("未写入图谱"))).toBe(true);
    expect(chat.evidenceLinks).toHaveLength(1);
    expect(article.evidenceLinks).toHaveLength(0);
    // Before confirm nothing is written.
    expect(vaultDocs(f)).toHaveLength(0);
    expect(ready.graph.tagCount).toBe(0);
    expect(ready.graph.docLinkCount).toBe(0);
    expect(ready.resultOk).toBe(false);

    const confirmed = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    expect(confirmed.status).toBe(200);
    const done = dataOf<MemoryIntakeRunStatus>(confirmed);
    expect(done.status).toBe("completed");
    expect(done.resultOk).toBe(true);
    expect(done.counts.added).toBe(2);
    expect(done.counts.updated).toBe(0);
    expect(done.counts.failed).toBe(0);
    expect(done.counts.memoriesCreated).toBe(2);

    const docs = vaultDocs(f);
    expect(docs).toHaveLength(2);
    const doneArticle = done.items.find((i) => i.relPath === "article.md")!;
    const doneChat = done.items.find((i) => i.relPath === "chat.txt")!;
    expect(doneArticle.docId).toBeTruthy();
    expect(doneArticle.memoryEntryId).toBeTruthy();
    expect(doneChat.memoryEntryId).toBeTruthy();

    const aDetail = f.engine.getVaultDocDetail(doneArticle.docId!);
    const cDetail = f.engine.getVaultDocDetail(doneChat.docId!);
    expect(aDetail.ok).toBe(true);
    expect(cDetail.ok).toBe(true);
    if (!aDetail.ok || !cDetail.ok) return;
    // Article: original text kept verbatim; source relPath + content hash in frontmatter.
    expect(aDetail.data.aiVisible).toBe(true);
    expect(aDetail.data.currentVersion).toBe(1);
    expect(aDetail.data.frontmatter["source_path"]).toBe("article.md");
    expect(aDetail.data.frontmatter["source_sha256"]).toBe(sha256Hex(ARTICLE));
    expect(aDetail.data.body).toContain("## 原文");
    expect(aDetail.data.body).toContain(ARTICLE.trim());
    expect(aDetail.data.body).toContain("# 装修总则");
    expect(aDetail.data.tags).toEqual(expect.arrayContaining(["AI标签", "装修资料"]));
    // Messy chat: AI-generated summary + original both kept; summary is clearly labelled.
    expect(cDetail.data.aiVisible).toBe(true);
    expect(cDetail.data.frontmatter["source_kind"]).toBe("messy");
    expect(cDetail.data.body).toContain("## AI 摘要（AI 生成，原文为事实依据）");
    expect(cDetail.data.body).toContain("聊了装修报价与主材自购的安排");
    expect(cDetail.data.body).toContain("本摘要由 dsh-official/test-model 生成");
    expect(cDetail.data.body).toContain("## 原文");
    expect(cDetail.data.body).toContain(CHAT.trim());
    expect(cDetail.data.body).toContain("## 相关文档（原文提及）");
    // Evidence link: chat -> article resolved as a real vault_link row.
    const resolvedLink = cDetail.data.outgoingLinks.find((l) => l.resolution === "resolved" && l.resolvedDocId === doneArticle.docId);
    expect(resolvedLink).toBeTruthy();
    // Uncertain AI relation was NOT written as a link.
    expect(cDetail.data.body).not.toContain("不存在的资料");

    // Real memory entries derived from AI summaries only.
    const memChat = f.engine.getMemoryDetail(doneChat.memoryEntryId!);
    const memArticle = f.engine.getMemoryDetail(doneArticle.memoryEntryId!);
    expect(memChat.ok).toBe(true);
    expect(memArticle.ok).toBe(true);
    if (memChat.ok && memArticle.ok) {
      expect(memChat.data.body).toContain("聊了装修报价与主材自购的安排");
      expect(memChat.data.body).toContain("本条摘要由 AI 生成");
      expect(memChat.data.body).toContain("原文为事实依据");
      expect(memChat.data.body).toContain(doneChat.docId!);
      expect(memChat.data.aiVisible).toBe(true);
      expect(memChat.data.kind).toBe("lesson");
      expect(memArticle.data.kind).toBe("fact");
      expect(memArticle.data.body).toContain(`sha256:${sha256Hex(ARTICLE)}`);
      expect(memArticle.data.sourceRefs.some((r) => (r as Record<string, unknown>)["id"] === doneArticle.docId)).toBe(true);
    }

    // Graph numbers come from real writes.
    expect(done.graph.provenance).toHaveLength(2);
    expect(done.graph.tagCount).toBeGreaterThanOrEqual(2);
    expect(done.graph.docLinkCount).toBeGreaterThanOrEqual(1);
    expect(done.graph.docLinks.some((l) => l.fromDocId === doneChat.docId && l.toDocId === doneArticle.docId)).toBe(true);
    expect(done.graph.uncertainRelations.length).toBeGreaterThanOrEqual(1);
    expect(done.graph.analyzedDocCount).toBe(0);
    expect(done.analysis.batchId).toBeNull();
    expect(done.analysis.note).toContain("知识库分析组件未启用");

    // aiVisible=true docs are selectable by the real vault_analysis pipeline.
    const pulled = f.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 10 });
    expect(pulled.ok).toBe(true);
    if (pulled.ok) {
      const ids = pulled.data.items.map((it) => String(it["docId"] ?? ""));
      expect(ids).toEqual(expect.arrayContaining([doneArticle.docId!, doneChat.docId!]));
      expect(pulled.data.items.every((it) => it["aiVisible"] === true)).toBe(true);
    }

    // Confirm retry is idempotent: receipts reused by content hash, no second ingest call.
    const ingestSpy = vi.spyOn(f.engine, "ingestVaultBatch");
    const again = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    expect(again.status).toBe(200);
    const againDone = dataOf<MemoryIntakeRunStatus>(again);
    expect(againDone.status).toBe("completed");
    expect(ingestSpy).not.toHaveBeenCalled();
    expect(vaultDocs(f)).toHaveLength(2);
    expect(f.engine.getVaultDocDetail(doneArticle.docId!).ok && (f.engine.getVaultDocDetail(doneArticle.docId!) as { data?: { currentVersion?: number } }).data?.currentVersion).toBe(1);

    // Same clientRequestId returns the same run without rescanning / recalling models.
    const modelCallsBefore = f.modelCalls.length;
    const dupStart = await startRun(f, { allowAiAnalysis: true, clientRequestId: "req-1" });
    expect(dataOf<MemoryIntakeRunStatus>(dupStart).runId).toBe(runId);
    expect(f.modelCalls.length).toBe(modelCallsBefore);

    // A brand-new run never deletes committed docs; unchanged files are duplicates.
    const modelCallsBefore2 = f.modelCalls.length;
    const second = await startRun(f, { allowAiAnalysis: true, clientRequestId: "req-2" });
    const secondRunId = dataOf<MemoryIntakeRunStatus>(second).runId;
    expect(secondRunId).not.toBe(runId);
    const secondReady = await waitStatus(f, secondRunId, ["ready_for_confirm"]);
    expect(secondReady.counts.candidates).toBe(0);
    expect(secondReady.counts.duplicate).toBe(3);
    expect(secondReady.counts.skipped).toBe(5);
    expect(f.modelCalls.length).toBe(modelCallsBefore2);
    const secondConfirm = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: secondRunId });
    expect(secondConfirm.status).toBe(200);
    expect(dataOf<MemoryIntakeRunStatus>(secondConfirm).status).toBe("completed");
    expect(vaultDocs(f)).toHaveLength(2);

    // Changed file on re-run -> incremental update produces a new version of the same doc.
    writeFileSync(join(f.root, "article.md"), `${ARTICLE}\n补充：验收时记得核对水电点位。\n`, "utf8");
    const third = await startRun(f, { allowAiAnalysis: true, clientRequestId: "req-3" });
    const thirdRunId = dataOf<MemoryIntakeRunStatus>(third).runId;
    const thirdReady = await waitStatus(f, thirdRunId, ["ready_for_confirm"]);
    expect(thirdReady.counts.candidates).toBe(1);
    expect(thirdReady.items.find((i) => i.relPath === "article.md")?.needsUpdate).toBe(true);
    const thirdConfirm = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: thirdRunId });
    const thirdDone = dataOf<MemoryIntakeRunStatus>(thirdConfirm);
    expect(thirdDone.status).toBe("completed");
    expect(thirdDone.counts.updated).toBe(1);
    expect(thirdDone.counts.added).toBe(0);
    expect(thirdDone.items.find((i) => i.relPath === "article.md")?.docId).toBe(doneArticle.docId);
    expect(thirdDone.items.find((i) => i.relPath === "article.md")?.docVersion).toBe(2);
    const updatedDetail = f.engine.getVaultDocDetail(doneArticle.docId!);
    expect(updatedDetail.ok).toBe(true);
    if (updatedDetail.ok) {
      expect(updatedDetail.data.currentVersion).toBe(2);
      expect(updatedDetail.data.body).toContain("验收时记得核对水电点位");
      expect(updatedDetail.data.aiVisible).toBe(true);
    }
    expect(vaultDocs(f)).toHaveLength(2);

    // Deleting nothing: a fresh run on the same folder has no scan/model calls before click.
    expect(Number((f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_ingest_runs WHERE run_id LIKE 'mi_%'").get() as { n?: unknown }).n ?? 0)).toBe(3);
  });

  it("never fabricates a summary when the model fails or is unavailable", async () => {
    const f1 = createFixture({ files: { "frag.txt": CHAT, "doc.md": ARTICLE }, model: { fail: true } });
    const run1 = dataOf<MemoryIntakeRunStatus>(await startRun(f1, { allowAiAnalysis: true, clientRequestId: "fail-1" })).runId;
    const ready1 = await waitStatus(f1, run1, ["ready_for_confirm"]);
    expect([...f1.modelCalls].sort()).toEqual(["doc.md", "frag.txt"]);
    for (const item of ready1.items) {
      expect(item.summaryStatus).toBe("failed");
      expect(item.summary).toBe("");
      expect(item.summaryError).toContain("模型不可用");
    }
    const confirmed1 = await callRoute(f1, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run1 });
    const done1 = dataOf<MemoryIntakeRunStatus>(confirmed1);
    expect(done1.status).toBe("completed");
    expect(done1.counts.added).toBe(2);
    expect(done1.counts.memoriesCreated).toBe(0);
    expect(done1.counts.summaryFailed).toBe(2);
    for (const item of done1.items) {
      expect(item.memoryEntryId).toBeUndefined();
      const detail = f1.engine.getVaultDocDetail(item.docId!);
      expect(detail.ok).toBe(true);
      if (detail.ok) {
        expect(detail.data.body).toContain("## AI 摘要（未生成）");
        expect(detail.data.body).toContain("摘要生成失败");
        expect(detail.data.body).toContain("未生成任何替代摘要");
        expect(detail.data.body).toContain("## 原文");
      }
    }
    const memories1 = f1.engine.listMemories({ limit: 50 });
    expect(memories1.ok).toBe(true);
    if (memories1.ok) expect(memories1.data).toHaveLength(0);

    // No model port at all -> explicit "model unavailable" failure, still no fake summary.
    const f2 = createFixture({ files: { "doc.md": ARTICLE }, model: null });
    const run2 = dataOf<MemoryIntakeRunStatus>(await startRun(f2, { allowAiAnalysis: true, clientRequestId: "none-1" })).runId;
    const ready2 = await waitStatus(f2, run2, ["ready_for_confirm"]);
    expect(f2.modelCalls).toEqual([]);
    expect(ready2.modelAvailable).toBe(false);
    expect(ready2.items[0]!.summaryStatus).toBe("failed");
    expect(ready2.items[0]!.summary).toBe("");
    expect(ready2.items[0]!.summaryError).toBe("DSH 默认模型尚未配置或不可用");
  });

  it("opens aiVisible only with explicit authorization; non-authorized docs cannot be selected by vault_analysis", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE, "b.md": `${ARTICLE}\n第二篇补充说明。` } });
    const runId = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: false, clientRequestId: "no-ai-1" })).runId;
    const ready = await waitStatus(f, runId, ["ready_for_confirm"]);
    expect(f.modelCalls).toEqual([]);
    expect(ready.allowAiAnalysis).toBe(false);
    for (const item of ready.items) {
      expect(item.summaryStatus).toBe("local-empty");
      expect(item.summary).toBe("");
      expect(item.aiVisible).toBe(false);
    }
    const confirmed = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    const done = dataOf<MemoryIntakeRunStatus>(confirmed);
    expect(done.status).toBe("completed");
    expect(done.counts.added).toBe(2);
    expect(done.counts.memoriesCreated).toBe(0);
    for (const item of done.items) {
      expect(item.aiVisible).toBe(false);
      const detail = f.engine.getVaultDocDetail(item.docId!);
      expect(detail.ok).toBe(true);
      if (detail.ok) {
        expect(detail.data.aiVisible).toBe(false);
        expect(detail.data.body).toContain("本次未开启 AI 分析，未生成摘要");
      }
    }
    const pulled = f.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 10 });
    expect(pulled.ok).toBe(true);
    if (pulled.ok) {
      const ids = pulled.data.items.map((it) => String(it["docId"] ?? ""));
      for (const item of done.items) expect(ids).not.toContain(item.docId!);
    }
  });

  it("keeps successful items on partial failure and retries only unfinished items via content-hash receipts", async () => {
    const B = `${ARTICLE}\n第二篇资料补充：木工阶段要提前确认柜体尺寸。`;
    const f = createFixture({ files: { "a.md": ARTICLE, "b.md": B } });
    const runId = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "part-1" })).runId;
    await waitStatus(f, runId, ["ready_for_confirm"]);

    // Change b.md after processing -> commit for b fails, a still succeeds.
    writeFileSync(join(f.root, "b.md"), `${B}\n中途被改动`, "utf8");
    const first = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    expect(first.status).toBe(200);
    const partial = dataOf<MemoryIntakeRunStatus>(first);
    expect(partial.status).toBe("ready_for_confirm");
    expect(partial.counts.added).toBe(1);
    expect(partial.counts.failed).toBe(1);
    expect(partial.resultOk).toBe(false);
    const aItem = partial.items.find((i) => i.relPath === "a.md")!;
    const bItem = partial.items.find((i) => i.relPath === "b.md")!;
    expect(aItem.outcome).toBe("committed");
    expect(aItem.docId).toBeTruthy();
    expect(bItem.outcome).toBe("failed");
    expect(bItem.commitError).toContain("已变化");
    expect(vaultDocs(f)).toHaveLength(1);
    expect(partial.rollback.available).toBe(true);

    // Restore b.md and retry: only b is written, a is reused from its receipt (no new version).
    writeFileSync(join(f.root, "b.md"), B, "utf8");
    const spy = vi.spyOn(f.engine, "ingestVaultBatch");
    const second = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    expect(second.status).toBe(200);
    const finished = dataOf<MemoryIntakeRunStatus>(second);
    expect(finished.status).toBe("completed");
    expect(finished.resultOk).toBe(true);
    expect(finished.counts.added).toBe(2);
    expect(finished.counts.failed).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(vaultDocs(f)).toHaveLength(2);
    const aDetail = f.engine.getVaultDocDetail(aItem.docId!);
    expect(aDetail.ok).toBe(true);
    if (aDetail.ok) {
      expect(aDetail.data.currentVersion).toBe(1);
      expect(aDetail.data.body).toContain(ARTICLE.trim());
    }
    const bDone = finished.items.find((i) => i.relPath === "b.md")!;
    expect(bDone.outcome).toBe("committed");
    expect(bDone.docId).toBeTruthy();
  });

  it("enforces verified-owner rollback over real HTTP and reports retained memories honestly", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE, "b.md": `${ARTICLE}\n第二篇。` } });
    const server = await startHttpServer(f);
    const started = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "http-1",
    });
    expect(started.status).toBe(200);
    const runId = dataOf<MemoryIntakeRunStatus>(started).runId;
    await waitStatus(f, runId, ["ready_for_confirm"]);
    const confirmed = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/confirm", { runId });
    expect(confirmed.status).toBe(200);
    const done = dataOf<MemoryIntakeRunStatus>(confirmed);
    expect(done.status).toBe("completed");
    expect(done.counts.added).toBe(2);
    const docIds = done.items.map((i) => i.docId!).filter(Boolean);
    expect(docIds).toHaveLength(2);

    // In-process fake context has no verified HTTP owner brand -> rollback refused.
    const unverified = await callRoute(f, "POST", "/onboarding/phase1/memory/runs/rollback", { runId, confirmed: true });
    expect(unverified.status).toBe(403);
    expect(errorCodeOf(unverified)).toBe("VERIFIED_OWNER_REQUIRED");
    // Missing explicit confirmation -> refused.
    const unconfirmed = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/rollback", { runId, confirmed: false });
    expect(unconfirmed.status).toBe(400);
    expect(errorCodeOf(unconfirmed)).toBe("OWNER_CONFIRMATION_REQUIRED");

    const rolled = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/rollback", { runId, confirmed: true });
    expect(rolled.status).toBe(200);
    const rolledData = dataOf<MemoryIntakeRunStatus>(rolled);
    expect(rolledData.status).toBe("rolled_back");
    expect(rolledData.rollback.rolledBackDocs).toBe(2);
    expect(rolledData.rollback.skippedDocs).toBe(0);
    expect(rolledData.rollback.retainedMemoryEntryIds).toHaveLength(2);
    expect(rolledData.graph.provenance).toHaveLength(0);
    expect(rolledData.counts.added).toBe(0);
    // Docs moved into the official vault trash; memory entries are retained (reported, not silently deleted).
    const trash = f.engine.listVaultTrash();
    expect(trash.ok).toBe(true);
    if (trash.ok) {
      for (const id of docIds) expect(trash.data.some((e) => e.docId === id)).toBe(true);
    }
    for (const memId of rolledData.rollback.retainedMemoryEntryIds) {
      expect(f.engine.getMemoryDetail(memId).ok).toBe(true);
    }
    await server.close();
  });

  it("updated-version docs are NOT removed by rollback (version guard), reported as skipped", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE } });
    const run1 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "ver-1" })).runId;
    await waitStatus(f, run1, ["ready_for_confirm"]);
    const done1 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run1 }));
    expect(done1.status).toBe("completed");
    const docId = done1.items[0]!.docId!;

    // Update the same doc to version 2 through a second run.
    writeFileSync(join(f.root, "a.md"), `${ARTICLE}\n第二版补充内容：开关高度统一到一米三。\n`, "utf8");
    const run2 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "ver-2" })).runId;
    await waitStatus(f, run2, ["ready_for_confirm"]);
    const done2 = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run2 }));
    expect(done2.status).toBe("completed");
    expect(done2.counts.updated).toBe(1);
    expect(done2.items[0]!.docVersion).toBe(2);

    // Rolling back run2 must NOT delete the doc (it is an update of an existing doc).
    const server = await startHttpServer(f);
    const rolled2 = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/rollback", { runId: run2, confirmed: true });
    expect(rolled2.status).toBe(200);
    const r2 = dataOf<MemoryIntakeRunStatus>(rolled2);
    expect(r2.rollback.rolledBackDocs).toBe(0);
    expect(r2.rollback.skippedDocs).toBe(1);
    expect(r2.status).toBe("completed");
    const stillThere = f.engine.getVaultDocDetail(docId);
    expect(stillThere.ok).toBe(true);
    if (stillThere.ok) expect(stillThere.data.currentVersion).toBe(2);

    // Rolling back run1 also skips this doc because its current version (2) is no longer run1's receipt.
    const rolled1 = await httpJson(server.port, "POST", "/onboarding/phase1/memory/runs/rollback", { runId: run1, confirmed: true });
    expect(rolled1.status).toBe(200);
    const r1 = dataOf<MemoryIntakeRunStatus>(rolled1);
    expect(r1.rollback.rolledBackDocs).toBe(0);
    expect(r1.rollback.skippedDocs).toBe(1);
    expect(f.engine.getVaultDocDetail(docId).ok).toBe(true);
    await server.close();
  });

  it("reuses committed docs when the same temp data dir is reopened by a new handler (restart)", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE } });
    const run1 = dataOf<MemoryIntakeRunStatus>(await startRun(f, { allowAiAnalysis: true, clientRequestId: "reopen-1" })).runId;
    await waitStatus(f, run1, ["ready_for_confirm"]);
    const done = dataOf<MemoryIntakeRunStatus>(await callRoute(f, "POST", "/onboarding/phase1/memory/runs/confirm", { runId: run1 }));
    expect(done.status).toBe("completed");
    const docId = done.items[0]!.docId!;
    // A new handler over the same data dir sees the committed vault doc and latest run.
    // Simulate a real process restart for directory grants: clear this dataDir's in-process canonical
    // grant map so the reopened runtime only knows handles granted by its own native chooser.
    try { f.storage.close(); } catch { /* already closed */ }
    const byDataDir = (globalThis as unknown as Record<symbol, Map<string, unknown> | undefined>)[
      Symbol.for("superfish.onboarding.phase1.memory.directoryGrants.byDataDir.v1")
    ];
    byDataDir?.delete(f.dataDir.replace(/[\/]+$/, ""));
    const reopened = createFixture({ files: {}, dataDir: f.dataDir, model: null });
    const latest = await callRoute(reopened, "GET", "/onboarding/phase1/memory/runs/latest");
    expect(latest.status).toBe(200);
    const latestData = dataOf<MemoryIntakeRunStatus | null>(latest);
    expect(latestData?.runId).toBe(run1);
    expect(reopened.engine.getVaultDocDetail(docId).ok).toBe(true);
    // Old run's directory handle belongs to the first grants map -> still usable there; a fresh
    // grants instance (after restart) does not have it, so recovery tells the user to re-pick.
    const staleStart = await startRun(reopened, { allowAiAnalysis: true, clientRequestId: "reopen-2", directoryName: f.handle });
    expect(staleStart.status).toBe(403);
    expect(errorCodeOf(staleStart)).toBe("DIRECTORY_NOT_AUTHORIZED");
  });

  it("pauses and resumes through the shared IngestService SQLite cursor, surviving a fresh service instance", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE, "b.txt": CHAT }, autoStart: false });
    const svc = createIntakeService(f, { autoStart: false });
    const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "pause-1" });
    expect(started.status).toBe("running");
    expect(await svc.processNextSlice(started.runId)).toBe(true);
    expect(svc.getStatus(started.runId).progress.processed).toBe(1);
    const paused = svc.pause(started.runId);
    expect(paused.status).toBe("paused");
    expect(paused.progress.processed).toBe(1);
    const callsAtPause = f.modelCalls.length;
    expect(await svc.processNextSlice(started.runId)).toBe(false);
    expect(f.modelCalls.length).toBe(callsAtPause);
    // State lives in sf_ingest_runs (SQLite), not in the dialog or the service instance.
    const stored = f.storage.controlDb.prepare("SELECT status, processed_count FROM sf_ingest_runs WHERE run_id = ?").get(started.runId) as { status?: string; processed_count?: number };
    expect(stored.status).toBe("paused");
    expect(Number(stored.processed_count)).toBe(1);

    const resumed = svc.resume(started.runId);
    expect(resumed.status).toBe("running");
    expect(await svc.processNextSlice(started.runId)).toBe(true);
    expect(svc.getStatus(started.runId).status).toBe("ready_for_confirm");
    expect(f.modelCalls.length).toBe(2);

    // A fresh service instance (e.g. dialog reopened / plugin reloaded) keeps progress and can confirm.
    const svc2 = createIntakeService(f, { autoStart: false });
    const ready2 = svc2.getStatus(started.runId);
    expect(ready2.status).toBe("ready_for_confirm");
    expect(ready2.progress.processed).toBe(2);
    const done = await svc2.confirm(started.runId, {
      actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "owner_panel:memory_intake_confirm",
    });
    expect(done.status).toBe("completed");
    expect(done.counts.added).toBe(2);
    svc.dispose();
    svc2.dispose();
  });

  it("really starts a vault_analysis batch via the AnalysisRunner after confirm (AI-visible docs only)", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const startBatch = vi.fn(() => true);
    const svc = createIntakeService(f, { autoStart: false, analysisRunner: { startBatch } });
    try {
      const started = await svc.startRun({ directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "analysis-1" });
      expect(await svc.processNextSlice(started.runId)).toBe(true);
      const done = await svc.confirm(started.runId, {
        actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "owner_panel:memory_intake_confirm",
      });
      expect(done.status).toBe("completed");
      expect(startBatch).toHaveBeenCalledTimes(1);
      const batchArg = (startBatch.mock.calls[0] as unknown[])[0] as { readonly batchId?: string };
      const itemsArg = (startBatch.mock.calls[0] as unknown[])[1] as ReadonlyArray<Record<string, unknown>>;
      expect(batchArg.batchId).toBeTruthy();
      expect(itemsArg.some((it) => it["docId"] === done.items[0]!.docId)).toBe(true);
      expect(done.analysis.batchId).toBe(batchArg.batchId ?? null);
      expect(done.analysis.status).toBe("running");
      expect(done.analysis.note).toContain("已启动知识库分析");
    } finally {
      svc.dispose();
    }
  });
});
