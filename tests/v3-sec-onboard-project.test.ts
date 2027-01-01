import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { LibraryStore } from "../src/storage/library-store.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";
import { createOnboardingProjectPort } from "../src/app/onboarding/project-port.ts";

const owner = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel:http", delegationRef: "owner_panel:review" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "sf-rollback-"));
  const store = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const db = store.controlDb, engine = new SuperfishEngine(store), lib = new LibraryStore(db, store.memoryDb);
  const drafts = new OnboardingDraftService({ db, projectPort: createOnboardingProjectPort(engine) });
  db.prepare(`INSERT INTO sf_ob3_scan_runs(run_id,mode,state,sessions_json,created_at,updated_at)
    VALUES('test','real_local_free','done',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run(JSON.stringify([{ sessionId: "s1", folder: "调研", title: "记录" }]));
  const [draft] = drafts.generateDrafts({ runId: "test" }).drafts;
  drafts.updateDrafts({ runId: "test", drafts: [{ ...draft, goalText: "调研", recommendedBots: [{ name: "助手", selected: true }] }] });
  const receipt = drafts.commit({ runId: "test", selectedDraftIds: [draft!.draftId], attribution: owner });
  const projectId = String(db.prepare("SELECT project_id FROM sf_projects").get()!.project_id);
  function save(kind: "credential" | "note", version = 1) {
    lib.transaction(() => lib.save({ identity: kind, sealed: kind === "credential" ? "FAKE_ENVELOPE" : null, stamp: null,
      item: { id: kind, kind, version, source: "owner", note: `正文${version}`, title: "资料", state: "active", location: "", account: "",
        sessionId: null, botId: null, environment: "", updatedAt: new Date().toISOString(), links: [{ projectId, name: "调研", shared: false, readers: [] }] } }, "save", "owner"));
  }
  return { db, receipt, projectId, save, lib, revoke: () => drafts.rollback(receipt.batchId, owner, true) };
}

it("retains later notes, revisions, links, events and session assignment, and explains the refusal", () => {
  const { db, receipt, projectId, save, revoke } = setup();
  save("note"); save("note", 2); save("credential");
  const rows = () => ["items", "projects", "versions", "events"].map(t => db.prepare(`SELECT * FROM sf_library_${t} ORDER BY rowid`).all());
  const before = rows();
  expect(revoke()).toMatchObject({ removedCount: 0, skippedEditedItems: [{ reason: expect.stringMatching(/资料.*2 版/) }] });
  expect(rows()).toEqual(before);
  expect(db.prepare("SELECT project_id FROM sf_sessions").get()?.project_id).toBe(projectId);
  expect(receipt.createdProjects[0]).toMatchObject({ projectId, pendingActions: ["goal_review", "member_appointment"] });
  expect(receipt.message).toMatch(/目标.*成员/);
});

it("reports credential detachment and keeps the global item and its versions", () => {
  const { save, revoke, lib } = setup();
  save("credential");
  expect(revoke()).toMatchObject({ removedCount: 1, detachedCredentialCount: 1, notices: [expect.stringContaining("全局凭据")] });
  expect(lib.get("credential")).toMatchObject({ sealed: "FAKE_ENVELOPE", item: { version: 2, links: [] } });
  expect(lib.history("credential")).toHaveLength(2);
});
