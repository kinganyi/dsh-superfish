// @vitest-environment node
/**
 * G3 O6/O7: canonical corpus pointers through hot→cold, direct cold excerpts, same-loc
 * multi-part selection, and trusted project resolution for corpus resource proposals.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CorpusV3Store } from "../src/storage/corpus-v3-store.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { N1KnowledgeService } from "../src/app/knowledge/n1-knowledge-service.ts";
import { LibraryService } from "../src/app/library-service.ts";
import { LibraryStore } from "../src/storage/library-store.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } } });

const codec = { supported: () => true, seal: async (_s: string, _i: string, p: string) => p, open: async (_s: string, _i: string, p: string) => p };

function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), "sf-rem-corpus-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const library = new LibraryService(new LibraryStore(storage.controlDb, storage.memoryDb), storage, codec);
  const service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb, library });
  const writer = openSqlite(storage.corpusV3.hotDbPath);
  cleanups.push(() => writer.close());
  const corpus = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
  return { root, storage, engine, library, service, writer, corpus };
}

function seedProject(w: ReturnType<typeof makeWorld>, sessionId = "main") {
  const project = w.storage.createProject({ name: "溯源项目", type: "mixed" });
  const bot = w.storage.createBot({ name: "主笔" }, "owner");
  const { sessionUid } = w.storage.upsertSession({ host: "dsh", sessionId, status: "active", botId: bot.botId, projectId: project.projectId, title: "原话" });
  w.storage.assignProjectRole({ projectKey: project.projectId, botId: bot.botId, role: "pm", sessionUid, sessionTitle: "原话", assignedBy: "owner" });
  return { projectId: project.projectId, botId: bot.botId, sessionUid };
}

function ingestOne(w: ReturnType<typeof makeWorld>, p: ReturnType<typeof seedProject>, text = "鲸尾设计要点", sessionId = "main") {
  const r = w.corpus.ingestBatch({ session: { host: "dsh", sessionId, title: "讨论", projectId: p.projectId, botId: p.botId, sessionUid: p.sessionUid },
    segments: [{ host: "dsh", sessionId, loc: "line:0", occurredAt: "2026-05-15T11:00:00.000Z", role: "user", recordKind: "dialogue", text }] });
  expect(r.errors).toEqual([]);
  return Number(w.writer.prepare("SELECT max(id) AS id FROM corpus_segment WHERE session_id=?").get(sessionId)!.id);
}

it("O6：热摘后归档仍可两跳溯源，直读冷卷可摘，同位置多分段按 part 命中", async () => {
  const w = makeWorld();
  const p = seedProject(w);
  const segId = ingestOne(w, p);
  const { memoryId } = await w.service.excerptCorpusToMemory({ segmentId: segId, text: "鲸尾设计要点" });
  const refs = JSON.parse(String(w.storage.memoryDb.prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id=?").get(memoryId)!.source_refs_json));
  expect(refs[0]).toMatchObject({ kind: "corpus_segment", volumeId: "hot", host: "dsh", sessionId: "main",
    sessionUid: p.sessionUid, loc: "line:0", projectId: p.projectId, scopeKind: "role", scopeId: "role:knowledge" });
  expect(refs[0].pointer).toBe("corpus:dsh:main#line:0");
  expect(JSON.stringify(refs)).toContain('"part":0');

  await w.service.reviewMemoryItem({ memoryId, action: "approve" }, "human:owner",
    { actorKind: "human", attribution: { actorKind: "human", actorId: "human:owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } });
  const entryId = String(w.storage.memoryDb.prepare("SELECT published_entry_id FROM mem_admissions WHERE proposal_id=?").get(memoryId)!.published_entry_id);
  const before = w.engine.resolveProvenance2Hop("memory", entryId);
  expect(before.ok && before.data.hop1.some(e => e.node.kind === "corpus_segment" && e.node.id === String(segId))).toBe(true);

  const rolled = w.corpus.rollColdVolume(undefined, { force: true });
  expect(rolled.rolled).toBe(true);
  const after = w.engine.resolveProvenance2Hop("memory", entryId);
  expect(after.ok && [...after.data.hop1, ...after.data.hop2].some(e => e.node.kind === "corpus_segment" && e.node.id === String(segId))).toBe(true);
  const coldNode = [...(after.ok ? after.data.hop1 : [])].find(e => e.node.kind === "corpus_segment")!.node;
  expect(coldNode.meta?.volumeId).toBe(rolled.volume!.volumeId);

  // 直读冷卷摘录、采纳，再溯源。
  const coldSeg = segId;
  const coldExcerpt = await w.service.excerptCorpusToMemory({ segmentId: coldSeg, volumeId: rolled.volume!.volumeId, text: "鲸尾设计要点" });
  const coldRefs = JSON.parse(String(w.storage.memoryDb.prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id=?").get(coldExcerpt.memoryId)!.source_refs_json));
  expect(coldRefs[0].volumeId).toBe(rolled.volume!.volumeId);
  expect(coldRefs[0].pointer).toContain("#line:0");
  await w.service.reviewMemoryItem({ memoryId: coldExcerpt.memoryId, action: "approve" }, "human:owner",
    { actorKind: "human", attribution: { actorKind: "human", actorId: "human:owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } });
  const coldEntry = String(w.storage.memoryDb.prepare("SELECT published_entry_id FROM mem_admissions WHERE proposal_id=?").get(coldExcerpt.memoryId)!.published_entry_id);
  const g2 = w.engine.resolveProvenance2Hop("memory", coldEntry);
  expect(g2.ok && [...g2.data.hop1, ...g2.data.hop2].some(e => e.node.kind === "corpus_segment")).toBe(true);

  // 同位置多分段：part 2 的指针必须命中 part 2 的段，不是 part 1。
  const multi = w.corpus.ingestBatch({ session: { host: "dsh", sessionId: "multi", title: "多段" },
    segments: [
      { host: "dsh", sessionId: "multi", loc: "same", part: 1, occurredAt: "2026-05-15T11:00:00.000Z", role: "user", text: "多段一" },
      { host: "dsh", sessionId: "multi", loc: "same", part: 2, occurredAt: "2026-05-15T11:00:00.000Z", role: "user", text: "多段二" },
    ] });
  expect(multi.errors).toEqual([]);
  const ids = w.writer.prepare("SELECT id, part FROM corpus_segment WHERE session_id='multi' ORDER BY part").all();
  const second = Number(ids.find(r => Number(r.part) === 2)!.id);
  const ex2 = await w.service.excerptCorpusToMemory({ segmentId: second, text: "多段二" });
  const refs2 = JSON.parse(String(w.storage.memoryDb.prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id=?").get(ex2.memoryId)!.source_refs_json));
  expect(refs2[0].pointer).toBe("corpus:dsh:multi#same.2");
  await w.service.reviewMemoryItem({ memoryId: ex2.memoryId, action: "approve" }, "human:owner",
    { actorKind: "human", attribution: { actorKind: "human", actorId: "human:owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "human_gate:owner_panel" } });
  const entry2 = String(w.storage.memoryDb.prepare("SELECT published_entry_id FROM mem_admissions WHERE proposal_id=?").get(ex2.memoryId)!.published_entry_id);
  const g3 = w.engine.resolveProvenance2Hop("memory", entry2);
  const hit2 = g3.ok ? [...g3.data.hop1, ...g3.data.hop2].find(e => e.node.kind === "corpus_segment") : undefined;
  expect(hit2?.node.id).toBe(String(second));
});

it("O7：旧 project 字段只接受唯一匹配，不把 A 的旧语料算到当前 B 会话头上", async () => {
  const w = makeWorld();
  const projectA = w.storage.createProject({ name: "旧项目甲", type: "mixed" });
  const projectB = w.storage.createProject({ name: "当前项目乙", type: "mixed" });
  const bot = w.storage.createBot({ name: "主笔" }, "owner");
  const { sessionUid } = w.storage.upsertSession({ host: "dsh", sessionId: "legacy-b", status: "active", botId: bot.botId, projectId: projectB.projectId, title: "会话" });
  w.storage.assignProjectRole({ projectKey: projectB.projectId, botId: bot.botId, role: "worker", sessionUid, sessionTitle: "会话", assignedBy: "owner" });
  const text = "见 https://docs.local/art 的说明";
  w.corpus.ingestBatch({ session: { host: "dsh", sessionId: "legacy-b", title: "旧项目会话", project: projectA.name, projectId: null,
    botId: bot.botId, sessionUid }, segments: [{ host: "dsh", sessionId: "legacy-b", loc: "line:1", occurredAt: "2026-05-15T11:00:00.000Z",
    role: "user", recordKind: "dialogue", text }] });
  const seg = Number(w.writer.prepare("SELECT id FROM corpus_segment WHERE session_id='legacy-b'").get()!.id);
  await expect(w.service.proposeCorpusResource({ segmentId: seg, location: "https://docs.local/art", title: "参照" }))
    .rejects.toMatchObject({ status: 403, code: "NO_MEMBERSHIP" });
  // 列表仍可显示该旧项目会话（筛选兼容），但其项目归属解析为唯一匹配的 A，不是 B。
  const listed = await w.service.listCorpusSessions({ projectId: projectA.name });
  expect(listed.items.some(s => s.sessionId === "legacy-b" && s.projectId === projectA.projectId)).toBe(true);

  // 同项目（显式 projectId）可成功进入待审资料。
  const goodSession = w.storage.upsertSession({ host: "dsh", sessionId: "good", status: "active", botId: bot.botId, projectId: projectB.projectId, title: "正常" });
  w.storage.assignProjectRole({ projectKey: projectB.projectId, botId: bot.botId, role: "worker", sessionUid: goodSession.sessionUid, sessionTitle: "正常", assignedBy: "owner" });
  w.corpus.ingestBatch({ session: { host: "dsh", sessionId: "good", title: "正常", projectId: projectB.projectId,
    botId: bot.botId, sessionUid: goodSession.sessionUid }, segments: [{ host: "dsh", sessionId: "good", loc: "line:1",
    occurredAt: "2026-05-15T11:00:00.000Z", role: "user", recordKind: "dialogue", text }] });
  const goodSeg = Number(w.writer.prepare("SELECT id FROM corpus_segment WHERE session_id='good'").get()!.id);
  const ok = await w.service.proposeCorpusResource({ segmentId: goodSeg, location: "https://docs.local/art", title: "参照" });
  expect(ok.status).toBe("pending");

  // 无归属：即使会话在 control 上属于 B，也不允许自动归到 B。
  const orphanSession = w.storage.upsertSession({ host: "dsh", sessionId: "orphan", status: "active", botId: bot.botId, projectId: projectB.projectId, title: "无归属" });
  w.storage.assignProjectRole({ projectKey: projectB.projectId, botId: bot.botId, role: "worker", sessionUid: orphanSession.sessionUid, sessionTitle: "无归属", assignedBy: "owner" });
  w.corpus.ingestBatch({ session: { host: "dsh", sessionId: "orphan", title: "无归属",
    botId: bot.botId, sessionUid: orphanSession.sessionUid }, segments: [{ host: "dsh", sessionId: "orphan", loc: "line:1",
    occurredAt: "2026-05-15T11:00:00.000Z", role: "user", recordKind: "dialogue", text }] });
  const orphanSeg = Number(w.writer.prepare("SELECT id FROM corpus_segment WHERE session_id='orphan'").get()!.id);
  await expect(w.service.proposeCorpusResource({ segmentId: orphanSeg, location: "https://docs.local/art", title: "参照" })).rejects.toMatchObject({ status: 403 });
});

it("O7：LibraryService.propose 可选可信来源项目在事务内复核不一致就拒绝", async () => {
  const w = makeWorld();
  const p = seedProject(w);
  const before = w.library.snapshot(p.projectId).items.length;
  await expect(w.library.propose("main", { kind: "document", title: "来源项目不符", location: "https://docs.local/x" }, false, "other-project"))
    .rejects.toThrow();
  expect(w.library.snapshot(p.projectId).items.length).toBe(before);
});
