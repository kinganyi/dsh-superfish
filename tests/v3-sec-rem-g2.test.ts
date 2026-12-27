import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { IngestBatchLedger, type CandidateInput } from "../src/storage/ingest-batch-ledger.ts";
import { IngestBatchService, type IngestBatchPorts } from "../src/app/ingest-batch/ingest-batch-service.ts";
import { createIngestBatchRouter } from "../src/host/routes/ingest-batch-routes.ts";
import { createFormalIngestPorts } from "../src/app/ingest-batch/formal-ports.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import { OneSelfService, createEvolutionPort, createGrowthSourcePorts } from "../src/app/one-self/service.ts";
import { createGrowthSourceSelection } from "../src/app/one-self/growth-source-selection.ts";
import { HomeGrowth } from "../src/app/one-self/growth.ts";
import { createDirectoryGrants } from "../src/app/onboarding/ingest-directory.ts";
import { IngestService } from "../src/app/onboarding/ingest-runner.ts";

const controlDir = new URL("../src/storage/migrations/control/", import.meta.url);
const controlSql = readdirSync(controlDir).filter((f) => f.endsWith(".sql")).sort()
  .map((f) => readFileSync(new URL(f, controlDir), "utf8"));
const base = { runId: "r", idempotencyKey: "preview-1", rootDirs: ["notes"], budgetCapTokens: 100,
  actor: "human:owner", onBehalfOf: "human:owner", delegationRef: "test/run", recordedBy: "test" };
const candidates: CandidateInput[] = ["m1", "m2", "n1"].map((candidateId) => ({
  candidateId, kind: candidateId.startsWith("m") ? "material" : "memory", title: `Title ${candidateId}`,
  sourceRef: `notes/${candidateId}`, excerptText: `Text ${candidateId}`, tags: ["local"], estTokens: 9,
}));

let db: SqlDatabase, ledger: IngestBatchLedger;

function ready(selected?: { material?: string[]; memory?: string[] }) {
  ledger.createPreviewRun({ ...base, previewFiles: candidates.map((c) => ({ sourceRef: c.sourceRef, status: "readable" as const })) });
  expect(ledger.confirmScope("r").ok).toBe(true);
  ledger.upsertCandidates("r", candidates);
  ledger.updateRunProgress("r", { deltaProcessed: candidates.length, status: "ready_for_selection" });
  if (selected?.material?.length) ledger.setSelection("r", { kind: "material", selectIds: selected.material, deselectIds: [] });
  if (selected?.memory?.length) ledger.setSelection("r", { kind: "memory", selectIds: selected.memory, deselectIds: [] });
}

beforeEach(() => {
  db = openSqlite(":memory:", { profile: "ephemeral" });
  db.exec("PRAGMA foreign_keys=ON");
  for (const sql of controlSql) db.exec(sql);
  ledger = new IngestBatchLedger(db);
});
afterEach(() => { try { db.close(); } catch { /* close */ } });

describe("G2 remaining — O2 durable write intent and idempotent recovery", () => {
  it("persists a per-item intent before the port and recovers an interrupted receipt without a second write", async () => {
    ready({ material: ["m1"] });
    const commitMaterial = vi.fn((items: Array<{ candidateId: string }>) =>
      items.map((i) => ({ candidateId: i.candidateId, committedRefId: "ref-m1", contentSha256: "sha-m1" })));
    const verifyCommitIntent = vi.fn((intent: { candidateId: string }) =>
      ({ candidateId: intent.candidateId, committedRefId: "ref-m1", contentSha256: "sha-m1" }));
    const svc = new IngestBatchService(ledger, { commitMaterial, verifyCommitIntent });
    const real = ledger.recordCommittedItems.bind(ledger);
    let fail = true;
    vi.spyOn(ledger, "recordCommittedItems").mockImplementation((...args: Parameters<typeof real>) => {
      if (fail) { fail = false; throw new Error("simulated crash before receipt"); }
      return real(...args);
    });
    await expect(svc.commitSelected("r", { batchToken: "b1" })).rejects.toThrow("simulated crash before receipt");
    expect(ledger.listCommitIntents("r")).toMatchObject([{ candidateId: "m1", sourceRef: "notes/m1", contentSha256: sha256Hex("Text m1") }]);
    expect(commitMaterial).toHaveBeenCalledTimes(1);
    expect(verifyCommitIntent).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT candidate_id, committed_ref_id FROM sf_ingest_commit_ledger").all())
      .toEqual([{ candidate_id: "m1", committed_ref_id: "ref-m1" }]);
    expect(ledger.getRun("r").status).toBe("partially_committed");
  });

  it("formal ports reuse the original doc for a changed candidate id only after content/writer/version proof", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-g2-rem-"));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    try {
      const engine = new SuperfishEngine(storage);
      const ports = createFormalIngestPorts(storage.controlDb, engine, undefined, storage.memoryDb);
      const one = ports.commitMaterial!([{ candidateId: "m-old", title: "标题 A", bodyText: "正文 A", tags: [], sourceRef: "notes/a" }]);
      expect(one).toHaveLength(1);
      const again = ports.commitMaterial!([{ candidateId: "m-new", title: "标题 A", bodyText: "正文 A", tags: [], sourceRef: "notes/a" }]);
      expect(again[0]!.committedRefId).toBe(one[0]!.committedRefId);
      // Same title but different body must NOT be claimed as the original object.
      const different = ports.commitMaterial!([{ candidateId: "m-other", title: "标题 A", bodyText: "另一段正文", tags: [], sourceRef: "notes/a" }]);
      expect(different[0]!.committedRefId).not.toBe(one[0]!.committedRefId);
    } finally { storage.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); }
  });

  it("verifies all live documents before reporting completed (old-token document gets its index on retry)", async () => {
    ready({ material: ["m1"], memory: ["n1"] });
    let prefillOk = false;
    const vaultMeta = { prefill: vi.fn(() => prefillOk), clear: vi.fn(), invalidateChanged: vi.fn(() => 0) };
    const mk = (withMemory: boolean) => new IngestBatchService(ledger, {
      commitMaterial: (items) => items.map((i) => ({ candidateId: i.candidateId, committedRefId: "ref-m1", contentSha256: "h1" })),
      ...(withMemory ? { commitMemory: (items: Array<{ candidateId: string }>) => items.map((i) => ({ candidateId: i.candidateId, committedRefId: "ref-n1", contentSha256: "h2" })) } : {}),
      vaultMeta,
    });
    const first = await mk(false).commitSelected("r", { batchToken: "b1" });
    expect(first.ok).toBe(false);
    expect(first.metaFailedRefIds).toEqual(["ref-m1"]);
    prefillOk = true;
    const second = await mk(true).commitSelected("r", { batchToken: "b2" });
    expect(second.ok).toBe(true);
    expect(vaultMeta.prefill).toHaveBeenCalledWith(expect.objectContaining({ committedRefId: "ref-m1" }), expect.objectContaining({ candidateId: "m1" }));
    expect(second.materialCommittedCount).toBe(0); // only this token's receipts are counted; the old doc is verified by prefill above
    expect(second.memoryCommittedCount).toBe(1);
  });
});

describe("G2 remaining — O4/O5 revoke claim expiry, stage and terminal replay", () => {
  it("records claim owner/expiry/stage and can reclaim an expired claim", () => {
    ready({ material: ["m1"] });
    ledger.beginCommit("r", "b1");
    expect(ledger.recordCommittedItems("r", [{ kind: "material", candidateId: "m1", committedRefId: "ref-m1" }], "b1")).toBeGreaterThan(0);
    ledger.finishCommit("r", "b1");
    const claim = ledger.claimRevoke("r", "b1", "c1", { actor: "owner", nowMs: 0, ttlMs: 50 });
    expect(claim.items).toHaveLength(1);
    const stored = JSON.parse(String(db.prepare("SELECT revoke_claim FROM sf_ingest_commit_ledger WHERE committed_ref_id='ref-m1'").get()!.revoke_claim));
    expect(stored).toMatchObject({ claim: "c1", actor: "owner", exp: 50, stage: "claimed" });
    expect(ledger.markRevokeStage("r", "b1", claim.claimValue, "ref-m1", "acting")).toBe(true);
    expect(JSON.parse(String(db.prepare("SELECT revoke_claim FROM sf_ingest_commit_ledger WHERE committed_ref_id='ref-m1'").get()!.revoke_claim)).stage).toBe("acting");
    expect(() => ledger.claimRevoke("r", "b1", "c2", { actor: "owner", nowMs: 10, ttlMs: 50 })).toThrow("REVOKE_IN_PROGRESS");
    const recovered = ledger.claimRevoke("r", "b1", "c2", { actor: "owner", nowMs: 60, ttlMs: 50 });
    expect(recovered.reclaimedRefIds).toEqual(["ref-m1"]);
    expect(recovered.items).toHaveLength(1);
    ledger.settleRevoke("r", "b1", "c2", "ref-m1", false, JSON.stringify({ disposition: "manual_edit" }));
  });

  it("replays a manual-retention terminal without re-calling the port after the visibility flag changes", async () => {
    ready({ material: ["m1"] });
    const revokeMaterialRef = vi.fn(() => true);
    const svc = new IngestBatchService(ledger, {
      commitMaterial: (items) => items.map((i) => ({ candidateId: i.candidateId, committedRefId: "ref-m1", contentSha256: "h1" })),
      revokeMaterialRef, getCommittedCurrentMeta: () => ({ "ref-m1": { lastModifiedBy: "owner", contentSha256: "h1" } }),
    });
    await svc.commitSelected("r", { batchToken: "b" });
    const first = await svc.revokeBatch("r", { batchToken: "b", actor: "owner" });
    expect(first).toMatchObject({ ok: true, retainedByManualEdit: ["ref-m1"], revokedRefIds: [] });
    expect(revokeMaterialRef).not.toHaveBeenCalled();
    // Same doc is now presented as app-owned again (visibility toggled elsewhere): terminal replay keeps it.
    const second = await svc.revokeBatch("r", { batchToken: "b", actor: "owner" });
    expect(second).toMatchObject({ retainedByManualEdit: ["ref-m1"], revokedRefIds: [] });
    expect(revokeMaterialRef).not.toHaveBeenCalled();
  });

  it("settles a previously successful revocation after an expired claim without calling the port again", async () => {
    ready({ material: ["m1"] });
    const revokeMaterialRef = vi.fn(() => true);
    const svc = new IngestBatchService(ledger, {
      commitMaterial: (items) => items.map((i) => ({ candidateId: i.candidateId, committedRefId: "ref-m1", contentSha256: "h1" })),
      revokeMaterialRef,
      getCommittedCurrentMeta: () => ({ "ref-m1": { lastModifiedBy: "worker", contentSha256: "h1" } }),
      getCommittedRevokeState: () => "revoked",
    });
    await svc.commitSelected("r", { batchToken: "b" });
    ledger.claimRevoke("r", "b", "oldclaim", { actor: "old", nowMs: 0, ttlMs: 1 });
    const outcome = await svc.revokeBatch("r", { batchToken: "b", actor: "owner" });
    expect(outcome).toMatchObject({ ok: true, revokedRefIds: ["ref-m1"], revokedMaterialCount: 1 });
    expect(revokeMaterialRef).not.toHaveBeenCalled();
  });

  it("rejects a direct router without formal ports before any reservation or fake receipt", async () => {
    ready({ material: ["m1"] });
    const router = createIngestBatchRouter({ ledger, service: new IngestBatchService(ledger) });
    const commit = await router({ method: "POST", path: "/superfish/api/v3/ingest-batches/commit", isOwner: true,
      body: { runId: "r", batchToken: "b1" } });
    expect(commit.status).toBe(503);
    expect(ledger.getRun("r").status).toBe("ready_for_selection");
    expect(db.prepare("SELECT count(*) AS n FROM sf_ingest_commit_ledger").get()?.n).toBe(0);
    const revoke = await router({ method: "POST", path: "/superfish/api/v3/ingest-batches/revoke", isOwner: true,
      body: { runId: "r", batchToken: "b1" } });
    expect(revoke.status).toBe(503);
  });
});

function oneSelfFixture() {
  const dir = mkdtempSync(join(tmpdir(), "sf-g2-rem-os-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  return { dir, storage, engine: new SuperfishEngine(storage), db: storage.controlDb };
}

describe("G2 remaining — O6/O8 growth withdrawal, intent idempotency", () => {
  it("O6: revokeMemoryRef withdraws a proposed excerpt without any negative feedback signal; missing memoryDb refuses", () => {
    const f = oneSelfFixture();
    try {
      const ports = createFormalIngestPorts(f.db, f.engine, undefined, f.storage.memoryDb);
      const written = ports.commitMemory!([{ candidateId: "c1", content: "资料摘录正文足够长", sourceRef: "notes/x" }]);
      expect(written).toHaveLength(1);
      const id = written[0]!.committedRefId;
      const before = Number(f.storage.memoryDb.prepare("SELECT count(*) AS n FROM mem_outcome_signals").get()?.n ?? 0);
      const ok = ports.revokeMemoryRef!(id, { runId: "r", batchToken: "b", actor: "human:reviewer",
        expected: { lastModifiedBy: "worker:directory-ingest", contentSha256: written[0]!.contentSha256 },
        candidateId: "c1", sourceRef: "notes/x" });
      expect(ok).toBe(true);
      expect(f.engine.getEvolutionProposal(id)).toMatchObject({ ok: true, data: { status: "withdrawn" } });
      expect(Number(f.storage.memoryDb.prepare("SELECT count(*) AS n FROM mem_outcome_signals").get()?.n ?? 0)).toBe(before);
      // Without memoryDb the same operation is refused and the proposal stays proposed.
      const noDb = createFormalIngestPorts(f.db, f.engine);
      const w2 = noDb.commitMemory!([{ candidateId: "c2", content: "另一条资料摘录正文", sourceRef: "notes/y" }]);
      expect(noDb.revokeMemoryRef!(w2[0]!.committedRefId, { runId: "r", batchToken: "b", actor: "human:reviewer",
        expected: { lastModifiedBy: "worker:directory-ingest", contentSha256: w2[0]!.contentSha256 },
        candidateId: "c2", sourceRef: "notes/y" })).toBe(false);
      expect(f.engine.getEvolutionProposal(w2[0]!.committedRefId)).toMatchObject({ ok: true, data: { status: "proposed" } });
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });

  it("O8: a formal proposal whose home projection was lost is found by exact intent and projected without a duplicate", async () => {
    const f = oneSelfFixture();
    try {
      const evolutionPort = createEvolutionPort(f.engine, undefined, f.storage.memoryDb);
      const svc = new OneSelfService({ db: f.db, modelPort: async function* () { yield "好的"; }, evolutionPort });
      const growth = (svc as unknown as { turns: { growth: HomeGrowth } }).turns.growth;
      const realWrite = (growth as unknown as { writeMessageProjection: (...a: unknown[]) => void }).writeMessageProjection;
      let failed = true;
      (growth as unknown as { writeMessageProjection: (...a: unknown[]) => void }).writeMessageProjection = (...a: unknown[]) => {
        if (failed) { failed = false; throw new Error("simulated projection crash"); }
        return realWrite.apply(growth, a);
      };
      const first = await svc.postChat({ message: "以后请先给我看小图对照。" });
      const userMessage = first.messages.find((m) => m.role === "user")!;
      expect(svc.listProposals().items).toHaveLength(0);
      const formal = f.storage.memoryDb.prepare("SELECT proposal_id FROM mem_admissions WHERE proposed_by='worker:one-self'").get() as
        { proposal_id?: string } | undefined;
      expect(formal?.proposal_id).toBeTruthy();
      const recovered = svc.reflect({ messageId: userMessage.messageId, quote: "以后请先给我看小图对照。" });
      expect(recovered?.proposalId).toBe(formal!.proposal_id);
      expect(svc.listProposals().items).toHaveLength(1);
      expect(evolutionPort.findByIntent?.({ source: "teaching", messageId: userMessage.messageId,
        quote: "以后请先给我看小图对照。", habit: "以后请先给我看小图对照。", scopeId: "bot:superfish",
        intentKey: sha256Hex(JSON.stringify(["bot:superfish", userMessage.messageId, "以后请先给我看小图对照。"])) })).toEqual({ proposalId: formal!.proposal_id });
      svc.dispose();
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });
});

describe("G2 remaining — O7 authorised growth source selection", () => {
  it("is empty and canPropose=false until the host authorises sources, logs access, and filters to the selection", () => {
    const f = oneSelfFixture();
    try {
      const selection = createGrowthSourceSelection(f.db);
      expect(selection.canPropose).toBe(false);
      expect(selection.corpus()).toEqual([]);
      expect(selection.knowledge()).toEqual([]);
      expect(selection.projects()).toEqual([]);
      selection.authorize({ corpus: [{ volumeId: "v", segmentId: 1 }], knowledge: ["doc1"], projects: ["p1"] });
      expect(selection.canPropose).toBe(true);
      expect(selection.corpus()).toEqual([{ volumeId: "v", segmentId: 1 }]);
      expect(selection.knowledge()).toEqual(["doc1"]);
      const audits = f.db.prepare("SELECT count(*) AS n FROM sf_os_audit_log WHERE category='home_growth_source_access'").get()?.n;
      expect(Number(audits ?? 0)).toBeGreaterThan(0);
      // Only the authorised ids are returned; no implicit full-store scan exists.
      const ports = createGrowthSourcePorts({ readCorpusSegmentWithContext: () => ({ ok: false }) } as never, selection, f.db);
      expect(ports.corpusReflection()).toEqual([]);
      selection.clear();
      expect(selection.canPropose).toBe(false);
      expect(selection.evidenceProvider("turn")).toEqual([]);
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });
});

describe("G2 remaining — Y5–Y8 growth hardening", () => {
  it("Y5: rejects a sourceRef carrying a credential instead of storing it in source_refs_json", () => {
    const f = oneSelfFixture();
    try {
      const evolutionPort = createEvolutionPort(f.engine, undefined, f.storage.memoryDb);
      const growth = new HomeGrowth(f.db, () => new Date().toISOString(), evolutionPort,
        { projectReview: () => [{ messageId: "d1", quote: "请核对尺寸对照", habit: "请核对尺寸对照",
          sourceRef: "token=Abc12345" }] });
      expect(growth.generateFromProjectReview()).toEqual([]);
      expect(Number(f.storage.memoryDb.prepare("SELECT count(*) AS n FROM mem_admissions").get()?.n ?? 0)).toBe(0);
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });

  it("Y6: effective() finds an older effective preference behind more than 40 newer pending rows", () => {
    const f = oneSelfFixture();
    try {
      const insert = f.db.prepare("INSERT INTO sf_os_proposals(proposal_id,kind,habit_text,evidence_quote,status,created_at) VALUES(?,?,?,?,'proposed',?)");
      for (let i = 0; i < 45; i++) insert.run(`p${i}`, "teaching", "h", "q", `2026-12-27T10:${String(i).padStart(2, "0")}:00Z`);
      insert.run("old-effective", "teaching", "h", "q", "2020-01-01T00:00:00Z");
      const port = { scopeId: "bot:superfish", propose: () => ({ status: "proposed" as const, proposalId: "x" }),
        decide: () => false, read: (id: string) => id === "old-effective"
          ? { status: "admitted", body: "旧的有效偏好", effective: true } : { status: "proposed", body: "", effective: false } } as never;
      const growth = new HomeGrowth(f.db, () => new Date().toISOString(), port);
      expect(growth.effective()).toContain("旧的有效偏好");
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });

  it("Y7: a credential split across stream chunks is held then redacted without invalidating the old cursor", async () => {
    const f = oneSelfFixture();
    try {
      const secret = "sk" + "-" + "A1b2C3d4E5f6G7h8I9j0K1l2";
      const gate = Promise.withResolvers<void>();
      const svc = new OneSelfService({ db: f.db, modelPort: async function* () {
        yield "开头 " + secret.slice(0, 12);
        await gate.promise;
        yield secret.slice(12) + " 结尾";
      } });
      const started = await svc.postChat({ message: "说一句话", stream: true });
      await new Promise((r) => setTimeout(r, 30));
      const mid = svc.getChat(started.turnId).messages.find((m) => m.role === "assistant")!;
      expect(mid.text).not.toContain(secret.slice(0, 12));
      const cursor = svc.readStream(started.turnId!, 0).cursor;
      gate.resolve();
      for (let i = 0; i < 100 && svc.getChat(started.turnId).state !== "completed"; i++) await new Promise((r) => setTimeout(r, 10));
      const end = svc.getChat(started.turnId);
      const reply = end.messages.find((m) => m.role === "assistant")!;
      expect(end.state).toBe("completed");
      expect(reply.text).toContain("〔已脱敏:openai_key〕");
      expect(reply.text).not.toContain(secret);
      expect(() => svc.readStream(started.turnId!, cursor)).not.toThrow();
      svc.dispose();
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });

  it("Y8: long portable record then short correction are both fully merged in <=1000-unit segments", () => {
    const f = oneSelfFixture();
    try {
      const svc = new OneSelfService({ db: f.db });
      const long = "长".repeat(1200);
      f.db.prepare("INSERT INTO sf_os_portable_messages(message_id,role,text,created_at) VALUES(?,?,?,?)")
        .run("pm-long", "assistant", long, "2026-12-27T00:00:00Z");
      f.db.prepare("INSERT INTO sf_os_portable_messages(message_id,role,text,created_at) VALUES(?,?,?,?)")
        .run("pm-fix", "user", "更正：看第二段", "2026-12-27T00:00:01Z");
      const out = svc.mergePortableToMain();
      expect(out.mergedCount).toBe(2);
      const msgs = f.db.prepare("SELECT text FROM sf_os_main_messages WHERE kind='portable_summary' ORDER BY seq").all();
      expect(msgs.length).toBeGreaterThanOrEqual(2);
      expect(msgs.every((m) => String(m.text).length <= 1000)).toBe(true);
      expect(msgs.map((m) => String(m.text)).join("")).toContain("更正：看第二段");
      expect(Number(f.db.prepare("SELECT count(*) AS n FROM sf_os_portable_messages WHERE merged_to_main=1").get()?.n)).toBe(2);
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });
});

describe("G2 remaining — O1 directory grant regression", () => {
  it("denies missing/revoked grants with 403, replays by clientRequestId, and never falls back to the synthetic sample", () => {
    const f = oneSelfFixture();
    try {
      const root = join(f.dir, "selected-dir");
      mkdirSync(root);
      writeFileSync(join(root, "note.md"), "# 标题\n一条可以预览的记录。\n");
      const grants = createDirectoryGrants();
      const ingest = new IngestService({ db: f.db, dataDir: f.dir, directoryHandles: grants.handles,
        ingestPorts: createFormalIngestPorts(f.db, f.engine, undefined, f.storage.memoryDb) });
      expect(() => ingest.previewDirectory({ directoryName: "not-granted" })).toThrowError(expect.objectContaining({ status: 403 }));
      expect(() => ingest.previewDirectory({})).toThrowError(expect.objectContaining({ status: 403 }));
      const name = grants.grant(root);
      const preview = ingest.previewDirectory({ directoryName: name });
      expect(preview.totalFiles).toBe(1);
      const first = ingest.startRun({ directoryName: name, clientRequestId: "same" });
      const replay = ingest.startRun({ directoryName: name, clientRequestId: "same" });
      expect(replay.runId).toBe(first.runId);
      grants.revoke(name);
      expect(() => ingest.previewDirectory({ directoryName: name })).toThrowError(expect.objectContaining({ status: 403 }));
      const again = grants.grant(root);
      expect(ingest.previewDirectory({ directoryName: again }).totalFiles).toBe(1);
      grants.clear();
      expect(() => ingest.previewDirectory({ directoryName: again })).toThrowError(expect.objectContaining({ status: 403 }));
    } finally { f.storage.close(); rmSync(f.dir, { recursive: true, force: true, maxRetries: 4 }); }
  });
});
