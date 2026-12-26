import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { IngestBatchLedger, type CandidateInput, type CandidateKind } from "../src/storage/ingest-batch-ledger.ts";
import { IngestBatchService, type IngestBatchPorts } from "../src/app/ingest-batch/ingest-batch-service.ts";
import { createIngestBatchRouter } from "../src/host/routes/ingest-batch-routes.ts";

const control = new URL("../src/storage/migrations/control/", import.meta.url);
const drafts = new URL("../migration-handoff/wb-k8/", import.meta.url);
const formalSqlNames = readdirSync(control).filter((file) => file.endsWith(".sql")).sort();
const pendingDraftUrls = ["0070_v85_ingest_batch_runs.sql.draft", "0071_v86_ingest_batch_candidates.sql.draft"]
  .filter((name) => !formalSqlNames.includes(name.slice(0, -".draft".length)))
  .map((name) => new URL(name, drafts));
const migrations = [
  ...formalSqlNames.map((file) => new URL(file, control)),
  ...pendingDraftUrls,
].map((file) => readFileSync(file, "utf8"));
const base = { runId: "r", idempotencyKey: "preview-1", rootDirs: ["notes"], budgetCapTokens: 100,
  actor: "human:owner", onBehalfOf: "human:owner", delegationRef: "test/run", recordedBy: "test" };
const candidates: CandidateInput[] = ["m1", "m2", "m3", "n1", "n2"].map((candidateId) => ({
  candidateId, kind: candidateId.startsWith("m") ? "material" : "memory", title: `Title ${candidateId}`,
  sourceRef: `notes/${candidateId}`, excerptText: `Text ${candidateId}`, tags: ["local"], estTokens: 9,
}));
const prefix = "/superfish/api/v3/ingest-batches/";
let db: SqlDatabase, ledger: IngestBatchLedger, service: IngestBatchService;
function write(items: Array<{ candidateId: string }>) {
  expect(db.isTransaction).toBe(false);
  return items.map(({ candidateId }) => ({ candidateId, committedRefId: `ref-${candidateId}` }));
}
function setup(ports: IngestBatchPorts = {}) {
  const commitMaterial = vi.fn(write), commitMemory = vi.fn(write);
  const svc = new IngestBatchService(ledger, { commitMaterial, commitMemory, ...ports });
  return { svc, commitMaterial, commitMemory, router: createIngestBatchRouter({ ledger, service: svc }) };
}
function select(kind: CandidateKind, ...ids: string[]) {
  return ledger.setSelection("r", { kind, selectIds: ids, deselectIds: [] });
}
function ready() {
  ledger.createPreviewRun(base);
  expect(ledger.confirmScope("r").ok).toBe(true);
  ledger.upsertCandidates("r", candidates);
  expect(service.acknowledgeChunkSettled("r")).toMatchObject({ ok: true, run: { status: "ready_for_selection" } });
}
function audit() {
  return db.prepare(`SELECT run_id, candidate_id, batch_token, committed_ref_id, revoked_at, revoke_note, revoke_claim
    FROM sf_ingest_commit_ledger ORDER BY id`).all();
}
beforeEach(() => {
  db = openSqlite(":memory:", { profile: "ephemeral" });
  db.exec("PRAGMA foreign_keys=ON");
  for (const sql of migrations) db.exec(sql);
  ledger = new IngestBatchLedger(db);
  service = new IngestBatchService(ledger);
});
afterEach(() => {
  try { expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]); } finally { db.close(); }
});

describe("K8 preview, selection and chunk ledger", () => {
  it("applies all control migrations and the two handoffs with enforced FKs", () => {
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(() => db.exec(`INSERT INTO sf_ingest_candidates(run_id,candidate_id,kind,title,source_ref,updated_at)
      VALUES ('absent','x','memory','x','notes/x','now')`)).toThrow(/FOREIGN KEY/);
    expect(() => db.exec(`INSERT INTO sf_ingest_commit_ledger(run_id,batch_token,candidate_id,kind,committed_ref_id)
      VALUES ('absent','b','x','memory','ref')`)).toThrow(/FOREIGN KEY/);
  });

  it("replays the original preview and locks a completed scanner snapshot by revision", () => {
    const initial = ledger.createPreviewRun({ ...base, initialStatus: "scanning" });
    expect(ledger.createPreviewRun({ ...base, runId: "unused", rootDirs: ["other"] })).toEqual(initial);
    expect(initial.status).toBe("scanning");
    expect(ledger.confirmScope("r").ok).toBe(false);
    const previewFiles = [
      { sourceRef: "notes/x", status: "readable" },
      { sourceRef: "notes/big", status: "skipped_too_large", reason: "large" },
      { sourceRef: "notes/private", status: "skipped_excluded", reason: "excluded" },
      { sourceRef: "notes/y", status: "needs_redaction", reason: "private" },
    ] as const;
    expect(ledger.finishPreview("r", { previewFiles: [...previewFiles] })).toMatchObject({ run: { totalFiles: 4, skippedFiles: 2 } });
    expect(ledger.getPreviewFiles("r")).toEqual(previewFiles);
    expect(ledger.confirmScope("r", { expectedRevision: initial.revision })).toEqual({ ok: false, code: "RUN_STATE_CONFLICT" });
    expect(ledger.confirmScope("r", { expectedRevision: initial.revision + 1 })).toMatchObject({
      ok: true, run: { status: "running", scopeHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    expect(ledger.confirmScope("r").ok).toBe(false);
    expect(ledger.finishPreview("r", { previewFiles: [] }).ok).toBe(false);
    ledger.updateRunProgress("r", { deltaProcessed: 1 });
    expect(service.acknowledgeChunkSettled("r")).toMatchObject({ run: { status: "running" } });
    ledger.updateRunProgress("r", { deltaProcessed: 1 });
    expect(service.acknowledgeChunkSettled("r")).toMatchObject({ run: { status: "ready_for_selection" } });
  });

  it("honors an explicit manifest including skipped and empty scopes", () => {
    ledger.createPreviewRun({ ...base, previewFiles: [
      { sourceRef: candidates[0].sourceRef, status: "readable" },
      { sourceRef: candidates[1].sourceRef, status: "skipped_too_large", reason: "size" },
    ] });
    ledger.confirmScope("r");
    expect(() => ledger.upsertCandidates("r", [candidates[0], candidates[1]])).toThrow("INVALID_INPUT");
    expect(() => ledger.upsertCandidates("r", [candidates[2]])).toThrow("INVALID_INPUT");
    expect(ledger.getReview("r").material).toEqual([]);
    expect(ledger.upsertCandidates("r", [candidates[0]]).upsertedCount).toBe(1);
    ledger.createPreviewRun({ ...base, runId: "empty", idempotencyKey: "empty", previewFiles: [] });
    expect(() => ledger.upsertCandidates("empty", candidates)).toThrow("INVALID_INPUT");
  });

  it("defaults to a finite cap, distinguishes explicit null, and stops on a zero allowance", () => {
    expect(ledger.createPreviewRun({ ...base, budgetCapTokens: undefined }).budgetCapTokens).toBeGreaterThan(0);
    expect(ledger.createPreviewRun({ ...base, runId: "u", idempotencyKey: "u", budgetCapTokens: null }).budgetCapTokens).toBeNull();
    ledger.createPreviewRun({ ...base, runId: "z", idempotencyKey: "z", budgetCapTokens: 0 });
    expect(ledger.confirmScope("z")).toMatchObject({ run: { status: "stopped_by_budget" } });
    expect(() => ledger.createPreviewRun({ ...base, budgetCapTokens: -1 })).toThrow("INVALID_INPUT");
  });

  it("previews start unselected and cannot authorize progress or a write", async () => {
    ledger.createPreviewRun(base);
    ledger.upsertCandidates("r", candidates);
    expect(db.prepare("SELECT SUM(user_selected) AS selected, COUNT(*) AS n FROM sf_ingest_candidates").get()).toMatchObject({ selected: 0, n: 5 });
    select("material", "m1");
    expect(ledger.updateRunProgress("r", { deltaTokens: 1, status: "running" }).ok).toBe(false);
    const { svc, commitMaterial } = setup();
    expect(await svc.commitSelected("r")).toEqual({ ok: false, code: "RUN_STATE_CONFLICT" });
    expect(commitMaterial).not.toHaveBeenCalled();
  });

  it("keeps two independent ID sets, including when wrong-kind IDs are sent", () => {
    ready();
    select("material", "m1", "m2", "m3");
    expect(select("memory", "n1", "n2")).toMatchObject({ selectedMaterialCount: 3, selectedMemoryCount: 2 });
    expect(ledger.setSelection("r", { kind: "material", selectIds: [], deselectIds: ["m1", "n2"] }))
      .toMatchObject({ selectedMaterialIds: ["m2", "m3"], selectedMemoryIds: ["n1", "n2"] });
    expect(select("memory", "m1").selectedMaterialIds).toEqual(["m2", "m3"]);
  });

  it("refresh merges stable metadata without restoring a cancelled check or choosing a new item", () => {
    ready();
    select("material", "m1", "m2");
    ledger.setSelection("r", { kind: "material", selectIds: [], deselectIds: ["m1"] });
    ledger.upsertCandidates("r", [{ ...candidates[0], title: "Updated" }, candidates[1],
      { ...candidates[2], candidateId: "m4", sourceRef: "notes/m4" }]);
    const review = service.getReviewSummary("r");
    expect(review.material.selectedIds).toEqual(["m2"]);
    expect(review.materialCandidates[0]).toMatchObject({ title: "Updated", userSelected: false });
  });

  it("rejects reclassifying a stable ID and atomically rolls back earlier rows of that chunk", () => {
    ready();
    select("material", "m1");
    expect(() => ledger.upsertCandidates("r", [{ ...candidates[1], title: "Unexpected" },
      { ...candidates[0], kind: "memory" }])).toThrow("CANDIDATE_ID_CONFLICT");
    expect(ledger.getReview("r").material[1].title).toBe(candidates[1].title);
    expect(service.getReviewSummary("r").memory.selectedIds).toEqual([]);
  });

  it("scopes select-all to distinct visible IDs; hidden and half-check counts use real rows of that kind", () => {
    ready();
    ledger.toggleVisibleSelection("r", { kind: "material", candidateIds: ["m1", "m2", "n1"], select: true });
    select("memory", "n2");
    const summary = service.getReviewSummary("r", { visibleMaterialIds: ["m2", "m3", "m2"], visibleMemoryIds: [] });
    expect(summary.material).toEqual({ selectedIds: ["m1", "m2"], selectedCount: 2, committedCount: 0, hiddenSelectedCount: 1, indeterminate: true });
    expect(summary.memory).toMatchObject({ selectedIds: ["n2"], hiddenSelectedCount: 1, indeterminate: false });
    ledger.toggleVisibleSelection("r", { kind: "material", candidateIds: ["m1", "n2"], select: false });
    expect(service.getReviewSummary("r", { visibleMaterialIds: ["m2", "n2", "stale"] }).material)
      .toMatchObject({ selectedIds: ["m2"], hiddenSelectedCount: 0, indeterminate: false });
  });

  it("pauses only on chunk settlement; reconnecting and resuming cannot change a manual pause cap", () => {
    ledger.createPreviewRun(base);
    ledger.confirmScope("r");
    const pause = service.requestPause("r");
    expect(pause).toMatchObject({ ok: true, run: { status: "pausing" } });
    expect(service.requestPause("r")).toMatchObject({ ok: true, run: { status: "pausing" } });
    expect(service.resumeRun("r").ok).toBe(false);
    expect(ledger.updateRunProgress("r", { deltaProcessed: 1, deltaTokens: 20, status: "running" }))
      .toMatchObject({ run: { status: "pausing", spentTokens: 20 } });
    const reopened = new IngestBatchService(new IngestBatchLedger(db));
    expect(reopened.acknowledgeChunkSettled("r")).toMatchObject({ run: { status: "paused", stopReason: "USER_PAUSED", spentTokens: 20, processedCount: 1 } });
    expect(reopened.resumeRun("r", { newBudgetCapTokens: 999 })).toMatchObject({ run: { status: "running", budgetCapTokens: 100, stopReason: null } });
  });

  it.each([100, 115])("stops at %i spent and requires a genuinely larger new cap", (spent) => {
    ledger.createPreviewRun(base);
    ledger.confirmScope("r");
    expect(ledger.updateRunProgress("r", { deltaTokens: spent, status: "ready_for_selection" }))
      .toMatchObject({ budgetStopped: true, run: { status: "stopped_by_budget", stopReason: "BUDGET_CAP_REACHED" } });
    for (const cap of [undefined, 80, spent, Infinity, 120.2]) {
      expect(service.resumeRun("r", { newBudgetCapTokens: cap })).toEqual({ ok: false, code: "BUDGET_INCREASE_REQUIRED" });
    }
    expect(service.requestPause("r").ok).toBe(false);
    expect(ledger.updateRunProgress("r", { status: "running" }).ok).toBe(false);
    expect(ledger.getRun("r").budgetCapTokens).toBe(100);
    expect(service.resumeRun("r", { newBudgetCapTokens: 150 })).toMatchObject({ run: { status: "running", budgetCapTokens: 150, spentTokens: spent } });
  });

  it("does not let a concurrent pause or an early budget stop sidestep the cap", () => {
    ledger.createPreviewRun(base);
    ledger.confirmScope("r");
    expect(service.stopForBudget("r").ok).toBe(true);
    expect(service.resumeRun("r", { newBudgetCapTokens: 90 }).ok).toBe(false);
    service.resumeRun("r", { newBudgetCapTokens: 110 });
    service.requestPause("r");
    ledger.updateRunProgress("r", { deltaTokens: 110 });
    expect(service.acknowledgeChunkSettled("r")).toMatchObject({ run: { status: "stopped_by_budget" } });
    expect(service.resumeRun("r").ok).toBe(false);
  });
});

describe("K8 commit and revocation", () => {
  beforeEach(ready);

  it("refuses both empty before any port or reservation", async () => {
    const { svc, commitMaterial, commitMemory } = setup();
    expect(await svc.commitSelected("r")).toEqual({ ok: false, code: "EMPTY_SELECTION" });
    expect(commitMaterial).not.toHaveBeenCalled();
    expect(commitMemory).not.toHaveBeenCalled();
    expect(ledger.getRun("r").commitBatchToken).toBeNull();
    expect(audit()).toEqual([]);
  });

  it("writes only exact material IDs and replays the same token after service reconstruction", async () => {
    const { svc, commitMaterial, commitMemory } = setup();
    select("material", "m2");
    const first = await svc.commitSelected("r", { batchToken: "b1" });
    expect(first).toMatchObject({ ok: true, batchToken: "b1", materialCommittedCount: 1, memoryCommittedCount: 0, failedCandidateIds: [] });
    expect(commitMaterial).toHaveBeenCalledWith([{ candidateId: "m2", title: "Title m2", bodyText: "Text m2", sourceRef: "notes/m2", tags: ["local"] }]);
    expect(commitMemory).not.toHaveBeenCalled();
    const reconnect = new IngestBatchService(new IngestBatchLedger(db), { commitMaterial, commitMemory });
    expect(await reconnect.commitSelected("r", { batchToken: "b1" })).toEqual(first);
    expect(commitMaterial).toHaveBeenCalledTimes(1);
    expect(ledger.getRun("r").status).toBe("committed");
    expect(svc.getReviewSummary("r").material.committedCount).toBe(1);
    expect(audit()).toHaveLength(1);
  });

  it("writes only exact memory IDs without touching materials", async () => {
    const { svc, commitMaterial, commitMemory } = setup();
    select("memory", "n1");
    expect(await svc.commitSelected("r")).toMatchObject({ ok: true, batchToken: expect.any(String), materialCommittedCount: 0, memoryCommittedCount: 1 });
    expect(commitMaterial).not.toHaveBeenCalled();
    expect(commitMemory).toHaveBeenCalledWith([{ candidateId: "n1", content: "Text n1", sourceRef: "notes/n1" }]);
  });

  it("pins the selection during an asynchronous write without keeping SQLite locked", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const commit = vi.fn(async (items) => { await pending; return write(items); });
    const { svc } = setup({ commitMaterial: commit });
    select("material", "m1");
    const first = svc.commitSelected("r", { batchToken: "b" });
    expect(db.isTransaction).toBe(false);
    expect(ledger.getRun("r").status).toBe("committing");
    expect(() => select("material", "m2")).toThrow("RUN_STATE_CONFLICT");
    expect(() => ledger.upsertCandidates("r", candidates)).toThrow("RUN_STATE_CONFLICT");
    const duplicate = svc.commitSelected("r", { batchToken: "b" });
    expect(await new IngestBatchService(ledger).commitSelected("r", { batchToken: "b" }))
      .toEqual({ ok: false, code: "RUN_STATE_CONFLICT" });
    release();
    expect(await first).toMatchObject({ materialCommittedCount: 1 });
    expect(await duplicate).toEqual(await first);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("records real successes only, tolerates partial failure and preserves the original receipt on retry", async () => {
    select("material", "m1", "m2");
    select("memory", "n1");
    const material = vi.fn(() => [
      { candidateId: "m1", committedRefId: "ref-m1" }, { candidateId: "m2", committedRefId: "ref-m1" },
      { candidateId: "n1", committedRefId: "wrong-kind" }, { candidateId: "m3", committedRefId: "not-selected" },
    ]);
    const memory = vi.fn(async () => { throw new Error("storage unavailable"); });
    const { svc } = setup({ commitMaterial: material, commitMemory: memory });
    const receipt = await svc.commitSelected("r", { batchToken: "partial" });
    expect(receipt).toMatchObject({ materialCommittedCount: 1, memoryCommittedCount: 0, failedCandidateIds: ["m2", "n1"] });
    expect(ledger.getRun("r").status).toBe("partially_committed");
    expect(audit()).toHaveLength(1);
    const retry = setup();
    const current = retry.svc.getReviewSummary("r");
    expect(await retry.svc.commitSelected("r", { batchToken: "retry", expectedSelection: {
      selectedMaterialIds: current.material.selectedIds, selectedMemoryIds: current.memory.selectedIds,
    } })).toMatchObject({ materialCommittedCount: 1, memoryCommittedCount: 1 });
    expect(retry.commitMaterial.mock.calls[0][0].map((r) => r.candidateId)).toEqual(["m2"]);
    expect(await svc.commitSelected("r", { batchToken: "partial" })).toEqual(receipt);
    expect(material).toHaveBeenCalledTimes(1);
    expect(memory).toHaveBeenCalledTimes(1);
    expect(audit()).toHaveLength(3);
  });

  it("even a zero-success attempt has a durable, run-bound receipt", async () => {
    select("material", "m3");
    const first = await service.commitSelected("r", { batchToken: "none" });
    expect(first).toMatchObject({ failedCandidateIds: ["m3"], committedRefs: [] });
    const { svc, commitMaterial } = setup();
    expect(await svc.commitSelected("r", { batchToken: "none" })).toEqual(first);
    expect(commitMaterial).not.toHaveBeenCalled();
    ledger.createPreviewRun({ ...base, runId: "other", idempotencyKey: "other" });
    await expect(svc.commitSelected("other", { batchToken: "none" })).rejects.toThrow("BATCH_TOKEN_CONFLICT");
  });

  it("records references once and never claims another candidate under a duplicate reference", () => {
    select("memory", "n1", "n2");
    ledger.beginCommit("r", "b");
    const items = ["n1", "n2"].map((candidateId) => ({ candidateId, kind: "memory" as const, committedRefId: "same" }));
    expect(ledger.recordCommittedItems("r", items, "b")).toBe(1);
    expect(ledger.recordCommittedItems("r", items, "b")).toBe(0);
    expect(ledger.finishCommit("r", "b").failedCandidateIds).toEqual(["n2"]);
    expect(audit()).toHaveLength(1);
  });

  it("revokes only this batch, protects both human markers, retains audit rows and never repeats removal", async () => {
    const revokeMaterialRef = vi.fn(async () => true), revokeMemoryRef = vi.fn(() => true);
    const getCommittedCurrentMeta = vi.fn(async () => ({
      "ref-m1": { lastModifiedBy: "human:owner" }, "ref-m2": { lastModifiedBy: "worker" },
      "ref-n1": { lastModifiedBy: "owner" }, "ref-n2": { lastModifiedBy: "worker" },
    }));
    const { svc } = setup({ revokeMaterialRef, revokeMemoryRef, getCommittedCurrentMeta });
    select("material", "m1", "m2");
    select("memory", "n1", "n2");
    await svc.commitSelected("r", { batchToken: "first" });
    select("material", "m3");
    await svc.commitSelected("r", { batchToken: "other" });
    const opts = { batchToken: "first", actor: "human:reviewer", reason: "wrong batch" };
    const outcome = await svc.revokeBatch("r", opts);
    expect(outcome).toMatchObject({ revokedMaterialCount: 1, revokedMemoryCount: 1, revokedRefIds: ["ref-m2", "ref-n2"],
      retainedByManualEdit: ["ref-m1", "ref-n1"], mode: "port" });
    expect(getCommittedCurrentMeta).toHaveBeenCalledWith(["ref-m1", "ref-m2", "ref-n1", "ref-n2"]);
    expect(revokeMaterialRef).toHaveBeenCalledWith("ref-m2", expect.objectContaining({ actor: opts.actor, batchToken: "first" }));
    expect(revokeMemoryRef).toHaveBeenCalledWith("ref-n2", expect.anything());
    const rows = audit();
    expect(rows).toHaveLength(5);
    expect(rows.filter((r) => !r.revoked_at).map((r) => r.candidate_id)).toEqual(["m1", "n1", "m3"]);
    expect(rows[1].revoke_note).toContain(opts.reason);
    expect(rows[4].revoke_note).toBeNull();
    expect(await svc.revokeBatch("r", opts)).toMatchObject({ revokedRefIds: [], retainedByManualEdit: ["ref-m1", "ref-n1"] });
    expect(revokeMaterialRef).toHaveBeenCalledTimes(1);
    expect(revokeMemoryRef).toHaveBeenCalledTimes(1);
  });

  it("does not revoke a changed hash or missing metadata; failed removal stays retryable", async () => {
    select("material", "m1", "m2", "m3");
    const revokeMaterialRef = vi.fn(() => false);
    const { svc } = setup({ commitMaterial: (items) => write(items).map((row) => ({ ...row, contentSha256: "old" })),
      getCommittedCurrentMeta: () => ({ "ref-m1": { lastModifiedBy: "worker", contentSha256: "new" },
        "ref-m3": { lastModifiedBy: "worker", contentSha256: "old" } }), revokeMaterialRef });
    await svc.commitSelected("r", { batchToken: "b" });
    expect(await svc.revokeBatch("r", { batchToken: "b", actor: "owner" })).toMatchObject({
      retainedByContentChange: ["ref-m1"], unverifiedRefIds: ["ref-m2"], failedRefIds: ["ref-m3"], revokedRefIds: [],
    });
    expect(revokeMaterialRef).toHaveBeenCalledTimes(1);
    expect(audit().every((r) => r.revoked_at === null && r.revoke_claim === null)).toBe(true);
  });

  it("declares ledger-only demo semantics, and never applies another run's token", async () => {
    select("memory", "n1");
    const { svc } = setup();
    await svc.commitSelected("r", { batchToken: "b" });
    ledger.createPreviewRun({ ...base, runId: "r2", idempotencyKey: "other" });
    const opts = { batchToken: "b", actor: "owner" };
    expect((await svc.revokeBatch("r2", opts)).revokedRefIds).toEqual([]);
    expect(audit()[0].revoked_at).toBeNull();
    expect(await svc.revokeBatch("r", opts)).toMatchObject({ mode: "ledger_only", ledgerOnlyRefIds: ["ref-n1"], revokedMemoryCount: 1 });
    expect(audit()[0].revoked_at).toEqual(expect.any(String));
  });

  it("claims a revoke once across service instances and releases unverified rows for retry", async () => {
    select("material", "m1");
    const revokeMaterialRef = vi.fn(() => true);
    const { svc } = setup({ revokeMaterialRef, getCommittedCurrentMeta: async () => { throw new Error("not available"); } });
    const opts = { batchToken: "b", actor: "owner" };
    await svc.commitSelected("r", opts);
    const first = svc.revokeBatch("r", opts);
    const second = new IngestBatchService(ledger).revokeBatch("r", opts);
    await expect(second).rejects.toThrow("REVOKE_IN_PROGRESS");
    expect(await first).toMatchObject({ unverifiedRefIds: ["ref-m1"], revokedRefIds: [] });
    expect(revokeMaterialRef).not.toHaveBeenCalled();
    expect(audit()[0].revoke_claim).toBeNull();
  });
});

describe("K8 owner router", () => {
  it("denies all ten paths before reading input for every non-owner", async () => {
    const { router } = setup();
    for (const action of ["create-preview", "confirm-scope", "candidates", "selection", "review", "pause", "ack-chunk", "resume", "commit", "revoke"]) {
      expect((await router({ method: action === "review" ? "GET" : "POST", path: prefix + action, isOwner: false,
        body: { ...base, isOwner: true } })).status).toBe(403);
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_ingest_batch_runs").get()?.n).toBe(0);
  });

  it("requires all four attribution fields, reports conflicts and accepts exact IDs only", async () => {
    const { router, commitMaterial, commitMemory } = setup();
    const post = (action: string, body = {}) => router({ method: "POST", path: prefix + action, isOwner: true, body: { runId: "r", ...body } });
    for (const field of ["actor", "onBehalfOf", "recordedBy", "delegationRef"]) {
      expect((await post("create-preview", { ...base, [field]: " " })).status).toBe(400);
    }
    expect((await post("create-preview", base)).status).toBe(200);
    expect((await post("confirm-scope")).status).toBe(200);
    expect((await post("confirm-scope")).status).toBe(409);
    expect((await post("candidates", { items: candidates })).status).toBe(200);
    expect((await post("pause")).body).toMatchObject({ run: { status: "pausing" } });
    expect((await post("ack-chunk")).body).toMatchObject({ run: { status: "paused" } });
    expect((await post("resume")).body).toMatchObject({ run: { status: "running" } });
    await post("ack-chunk");
    await post("selection", { kind: "material", candidateIds: ["m2"], select: true });
    const review = await router({ method: "GET", path: prefix + "review?runId=r&visibleMaterialIds=m3", isOwner: true });
    expect(review.body).toMatchObject({ material: { hiddenSelectedCount: 1 }, run: { actor: base.actor, status: "ready_for_selection" } });
    expect((await post("commit", { count: 1 })).status).toBe(400);
    expect((await post("commit", { selectedMaterialIds: [], selectedMemoryIds: [] })).status).toBe(400);
    expect((await post("commit", { selectedMaterialIds: ["m1"], selectedMemoryIds: [] })).status).toBe(409);
    expect(commitMaterial).not.toHaveBeenCalled();
    expect((await post("commit", { batchToken: "b", selectedMaterialIds: ["m2"], selectedMemoryIds: [] })).status).toBe(200);
    expect(commitMaterial).toHaveBeenCalledTimes(1);
    expect(commitMemory).not.toHaveBeenCalled();
    expect((await post("revoke", { batchToken: "b", actor: "not-the-original-actor" })).status).toBe(200);
    expect(JSON.parse(String(audit()[0].revoke_note)).actor).toBe(base.actor);
  });

  it("hides SQL and stack text for unknown failures", async () => {
    const { router } = setup();
    vi.spyOn(ledger, "getRun").mockImplementationOnce(() => { throw new Error("SELECT private FROM sensitive\n at db:42"); });
    const response = await router({ method: "POST", path: prefix + "pause", body: { runId: "r" }, isOwner: true });
    expect(response).toEqual({ status: 500, body: { ok: false, code: "INTERNAL_ERROR", message: "暂时无法处理这批资料，请稍后重试。" } });
    expect(JSON.stringify(response)).not.toMatch(/SELECT|sensitive|db:42|stack/);
  });
});


describe("K8 revoke vaultMeta cleanup ordering", () => {
  it("clears vaultMeta only after port confirms revocation, never on failed or throwing port", async () => {
    ready();
    select("material", "m1", "m2");
    const clear = vi.fn();
    const vaultMeta = { prefill: vi.fn(() => true), clear, invalidateChanged: vi.fn(() => 0) };
    let allowM2 = false;
    const revokeMaterialRef = vi.fn((id: string) => {
      if (id === "ref-m1") throw new Error("downstream port error");
      if (!allowM2) return false;
      return true;
    });
    const { svc } = setup({
      vaultMeta,
      revokeMaterialRef,
      commitMaterial: (items) => write(items).map(r => ({ ...r, contentSha256: "h1" })),
      getCommittedCurrentMeta: () => ({
        "ref-m1": { lastModifiedBy: "worker", contentSha256: "h1" },
        "ref-m2": { lastModifiedBy: "worker", contentSha256: "h1" },
      }),
    });
    await svc.commitSelected("r", { batchToken: "b1" });
    const first = await svc.revokeBatch("r", { batchToken: "b1", actor: "human:owner" });
    expect(first.ok).toBe(false);
    expect(first.failedRefIds.sort()).toEqual(["ref-m1", "ref-m2"]);
    expect(clear).not.toHaveBeenCalled();

    allowM2 = true;
    revokeMaterialRef.mockImplementation((id: string) => id === "ref-m2");
    const second = await svc.revokeBatch("r", { batchToken: "b1", actor: "human:owner" });
    expect(second.revokedRefIds).toEqual(["ref-m2"]);
    expect(second.failedRefIds).toEqual(["ref-m1"]);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledWith("ref-m2");
  });
});

describe("K8 DirectoryCommit crash reservation recovery", () => {
  it("DirectoryCommit orphaned committing recovery allows retry of only uncommitted items and still blocks live concurrent commit", async () => {
    const { DirectoryCommit } = await import("../src/app/onboarding/directory-commit.ts");
    const notes = [
      { id: "dn1", title: "笔记一", content: "正文一", tags: ["笔记"], sourceFile: "a.md" },
      { id: "dn2", title: "笔记二", content: "正文二", tags: ["笔记"], sourceFile: "b.md" },
    ];
    const row = { run_id: "dc-rec-1", status: "ready_for_confirm", directory_name: "初建夹", notes_json: JSON.stringify(notes), memory_json: "[]", import_batch_id: null } as never;
    const vaultMeta = { prefill: () => true, clear: () => {}, invalidateChanged: () => 0 };
    const actor = { actor: "human:owner", onBehalfOf: "human:owner", recordedBy: "test", delegationRef: "test/commit" };

    // First attempt only produces receipt for dn1 -> dn1 durably committed, dn2 not committed
    const firstCalls: string[][] = [];
    const dc1 = new DirectoryCommit(db, { vaultMeta, commitMaterial: async (items) => {
      firstCalls.push(items.map(i => i.candidateId));
      return items.slice(0, 1).map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId, contentSha256: "sha-" + i.candidateId }));
    } });
    const r1 = await dc1.confirm(row, ["dn1", "dn2"], [], actor);
    expect(r1.importedDocsCount).toBe(1);

    // Simulate abrupt process crash leaving 'committing' stuck in DB (new instance = restarted process)
    db.prepare("UPDATE sf_ingest_batch_runs SET status='committing', commit_batch_token='dead-process-token' WHERE run_id=?").run("dc-rec-1");
    const secondCalls: string[][] = [];
    const dc2 = new DirectoryCommit(db, { vaultMeta, commitMaterial: async (items) => {
      secondCalls.push(items.map(i => i.candidateId));
      return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId, contentSha256: "sha-" + i.candidateId }));
    } });
    const r2 = await dc2.confirm(row, ["dn1", "dn2"], [], actor);
    expect(r2.ok).toBe(true);
    expect(r2.importedDocsCount).toBe(2);
    expect(secondCalls).toEqual([["dn2"]]); // already-committed dn1 never re-submitted!

    // Genuine concurrent in-flight commit must still be rejected with 409 COMMIT_IN_PROGRESS
    let releaseHang!: () => void;
    const hang = new Promise<void>(resolve => { releaseHang = resolve; });
    const notesB = [{ id: "dnB", title: "在途", content: "在途正文", tags: ["笔记"], sourceFile: "c.md" }];
    const rowB = { run_id: "dc-live-2", status: "ready_for_confirm", directory_name: "初建夹2", notes_json: JSON.stringify(notesB), memory_json: "[]", import_batch_id: null } as never;
    const dc3 = new DirectoryCommit(db, { vaultMeta, commitMaterial: async (items) => {
      await hang;
      return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId, contentSha256: "s" }));
    } });
    const pFirst = dc3.confirm(rowB, ["dnB"], [], actor);
    await new Promise(r => setTimeout(r, 50));
    await expect(dc3.confirm(rowB, ["dnB"], [], actor)).rejects.toMatchObject({ code: "COMMIT_IN_PROGRESS", status: 409 });
    releaseHang();
    const liveDone = await pFirst;
    expect(liveDone.ok).toBe(true);
  });
});

it("hasActiveCommit keeps tracking surviving in-flight token when a concurrent losing token exits early", async () => {
  ready();
  select("material", "m1");
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const svc = new IngestBatchService(ledger, { commitMaterial: async (items) => {
    await hold;
    return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId }));
  } });
  const pA = svc.commitSelected("r", { batchToken: "tok-A" });
  // tok-B starts while tok-A is in flight: reservation conflict returns quickly and runs its own finally cleanup
  const rB = await svc.commitSelected("r", { batchToken: "tok-B" });
  expect(rB.ok).toBe(false);
  // tok-A is still running, so runId must remain active (regression guard for Set<runId> premature delete)
  expect(svc.hasActiveCommit("r")).toBe(true);
  release();
  const doneA = await pA;
  expect(doneA.ok).toBe(true);
  expect(svc.hasActiveCommit("r")).toBe(false);
});

describe("K8 cross-instance active commit refcount and canonical scope", () => {
  it("same-token concurrent commit across separate service instances keeps live active flag until real owner finishes", async () => {
    ready();
    select("material", "m1");
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const svc1 = new IngestBatchService(ledger, { commitMaterial: async (items) => {
      await hold;
      return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId }));
    } });
    const svc2 = new IngestBatchService(ledger, { commitMaterial: async (items) => items.map(i => ({ candidateId: i.candidateId, committedRefId: "wrong-" + i.candidateId })) });
    const pA = svc1.commitSelected("r", { batchToken: "shared-token" });
    const rB = await svc2.commitSelected("r", { batchToken: "shared-token" });
    expect(rB.ok).toBe(false);
    expect(svc2.hasActiveCommit("r")).toBe(true);
    release();
    const doneA = await pA;
    expect(doneA.ok).toBe(true);
    expect(svc1.hasActiveCommit("r")).toBe(false);
    expect(svc2.hasActiveCommit("r")).toBe(false);
  });

  it("two DirectoryCommit instances on same db never release each other live commit and never duplicate submit", async () => {
    const { DirectoryCommit } = await import("../src/app/onboarding/directory-commit.ts");
    const vaultMeta = { prefill: () => true, clear: () => {}, invalidateChanged: () => 0 };
    const actor = { actor: "human:owner", onBehalfOf: "human:owner", recordedBy: "test", delegationRef: "test/x" };
    const note = { id: "dc-cross-1", title: "交叉实例", content: "交叉正文", tags: ["笔记"], sourceFile: "x.md" };
    const rowC = { run_id: "dc-cross-run", status: "ready_for_confirm", directory_name: "交叉夹", notes_json: JSON.stringify([note]), memory_json: "[]", import_batch_id: null } as never;

    let releaseA!: () => void;
    const hangA = new Promise<void>(resolve => { releaseA = resolve; });
    const aCalls: string[][] = [];
    const dcA = new DirectoryCommit(db, { vaultMeta, commitMaterial: async (items) => {
      aCalls.push(items.map(i => i.candidateId));
      await hangA;
      return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId, contentSha256: "hA" }));
    } });
    const bCalls: string[][] = [];
    const dcB = new DirectoryCommit(db, { vaultMeta, commitMaterial: async (items) => {
      bCalls.push(items.map(i => i.candidateId));
      return items.map(i => ({ candidateId: i.candidateId, committedRefId: "ref-" + i.candidateId, contentSha256: "hB" }));
    } });

    const pA = dcA.confirm(rowC, ["dc-cross-1"], [], actor);
    await new Promise(r => setTimeout(r, 40));
    await expect(dcB.confirm(rowC, ["dc-cross-1"], [], actor)).rejects.toMatchObject({ code: "COMMIT_IN_PROGRESS", status: 409 });
    expect(bCalls).toHaveLength(0);
    releaseA();
    const doneA = await pA;
    expect(doneA.ok).toBe(true);
    expect(aCalls).toEqual([["dc-cross-1"]]);
  });
});
