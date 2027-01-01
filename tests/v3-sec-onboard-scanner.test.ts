import { it, expect, onTestFinished, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, truncateSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { OnboardingScanService } from "../src/app/onboarding/scan-service.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";
import { redactCorpusText } from "../src/domain/redact.ts";
import { sanitizeScanText } from "../src/app/onboarding/scan-privacy.ts";
import { redactSnippet, scanOnboardingSessions } from "../src/host/assets/onboarding-scanner.mjs";

const fake = "FAKE_PLACEHOLDER_9876";
const token = ["s", "k", "-"].join("") + fake;
it("masks test credentials with and without labels in the standalone asset and host", () => {
  for (const sample of [token, ["ghp", fake].join("_"), "Bearer " + fake, "eyJ" + fake + "." + fake + "." + fake,
    "password: " + fake, "密码：" + fake]) {
    expect(redactCorpusText(sample, 0).storedText).not.toContain(fake);
    expect(redactSnippet(sample).text).not.toContain(fake);
    expect(sanitizeScanText(sample)).not.toContain(fake);
  }
  for (const k of ["密码", "口令", "密钥", "凭据", "令牌", "私钥"]) for (const sep of ["是", "为", "=", ":", "："]) {
    const input = k + sep + fake;
    expect(redactSnippet(input).text + sanitizeScanText(input)).not.toContain(fake);
  }
  for (const sample of ["1234567890abcdef".repeat(2), "AbCdEF23Pq89Zxy0".repeat(2)]) {
    expect(redactSnippet(sample).text + sanitizeScanText(sample)).not.toContain(sample);
  }
  expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).files).toContain("lib/host/assets/onboarding-scanner.mjs");
});

it("streams deltas, masks snapshots, drafts and bubbles, and distinguishes a partial scan from an empty one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-scan-")), logs = join(dir, "logs"); mkdirSync(logs);
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const db = storage.controlDb, options = { db, dataDir: dir, realSessionsRoot: logs };
  const scans = new OnboardingScanService(options);
  onTestFinished(() => { scans.dispose(); storage.close(); rmSync(dir, { recursive: true, force: true }); });
  await expect(scans.startScan({ mode: "unknown" })).rejects.toMatchObject({ code: "INVALID_SCAN_MODE" });
  for (const [i, id] of ["session-1", "session-2", token].entries()) writeFileSync(join(logs, `${i}.jsonl`), [
    { type: "session", id, title: `展会预算 ${token}`, folder: "展会" }, { type: "user/message", text: "口令为" + fake },
  ].map(x => JSON.stringify(x)).join("\n"));
  writeFileSync(join(logs, "broken.zstd"), "broken");
  writeFileSync(join(logs, "large.jsonl"), ""); truncateSync(join(logs, "large.jsonl"), 33 * 1024 * 1024);
  const chunks: unknown[][] = [];
  await scanOnboardingSessions(logs, { batchSize: 1, onBatch: (p: any) => chunks.push(p.sessions) });
  expect(chunks.map(c => c.length)).toEqual([1, 1]);
  const { runId } = await scans.startScan({ mode: "real_local_free" });
  await vi.waitFor(() => expect(scans.getProgress(runId).state).toBe("done"));
  const progress = new OnboardingScanService(options).getProgress(runId);
  expect(progress).toMatchObject({ partial: true, invalidIdCount: 1, skippedUnreadableCount: 1, skippedTooLargeCount: 1,
    bubbles: [{ label: "展会", conversationCount: 2 }] });
  const drafts = new OnboardingDraftService({ db });
  const generated = drafts.generateDrafts({ runId });
  expect(generated.drafts).toHaveLength(1);
  drafts.updateDrafts({ runId, drafts: [{ ...generated.drafts[0], goalText: "私钥是" + fake, overlapHint: token }] });
  const snapshot = db.prepare("SELECT * FROM sf_ob3_scan_runs").all();
  expect(JSON.stringify([chunks, snapshot, progress, generated, db.prepare("SELECT * FROM sf_ob3_drafts").all()])).not.toContain(fake);
  db.prepare("UPDATE sf_ob3_scan_runs SET sessions_json=?,error_text=? WHERE run_id=?")
    .run(JSON.stringify([{ sessionId: "s1", title: token }]), token, runId);
  expect(new OnboardingScanService({ db, dataDir: dir }).scrubStoredSnapshots()).toEqual({ cleaned: 1, failed: 0 });
  expect(JSON.stringify(db.prepare("SELECT * FROM sf_ob3_scan_runs").all())).not.toContain(fake);
});
