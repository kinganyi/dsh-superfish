/**
 * W3 self line — G2 review yellow items Y5–Y8 regression evidence.
 * Y5 sourceRef boundary, Y6 effective preference paging, Y7 stable stream + reset, Y8 segmented merge.
 */
import { describe, expect, it, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { OneSelfService, createEvolutionPort } from "../src/app/one-self/service.ts";
import { HomeGrowth } from "../src/app/one-self/growth.ts";

function oneSelfFixture() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-y5-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  onTestFinished(() => { try { storage.close(); } catch { /* ignore */ } rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  return { dir, storage, engine: new SuperfishEngine(storage), db: storage.controlDb };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("W3-self Y5 sourceRef boundary", () => {
  it("Y5: a direct evolution-port sourceRef with credential is refused before storage; a safe sourceRef is kept", () => {
    const f = oneSelfFixture();
    const fake = "FAKE_PLACEHOLDER_9876";
    const port = createEvolutionPort(f.engine, undefined, f.storage.memoryDb);
    const base = { source: "project_review" as const, messageId: "d1", quote: "请保持简洁", habit: "请保持简洁",
      scopeId: "bot:superfish", intentKey: "y5-intent-1" };
    expect(() => port.propose({ ...base, sourceRef: "token=" + fake }))
      .toThrowError(expect.objectContaining({ code: "GROWTH_SOURCE_INVALID" }));
    expect(Number(f.storage.memoryDb.prepare("SELECT count(*) AS n FROM mem_admissions").get()?.n ?? 0)).toBe(0);

    const ok = port.propose({ ...base, intentKey: "y5-intent-2", sourceRef: "project:review:7" });
    expect(ok.status).toBe("proposed");
    const row = f.storage.memoryDb.prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id=?").get(ok.proposalId) as { source_refs_json: string };
    expect(JSON.parse(row.source_refs_json)[0]).toMatchObject({ sourceRef: "project:review:7" });

    const growth = new HomeGrowth(f.db, () => new Date().toISOString(), port, {
      projectReview: () => [{ messageId: "d1", quote: "请保持简洁", habit: "请保持简洁", sourceRef: "token=" + fake }],
    });
    expect(growth.generateFromProjectReview()).toEqual([]);
  });
});

describe("W3-self Y6 effective preference paging", () => {
  it("Y6: an older effective preference survives 45 newer pending/rejected proposals", () => {
    const f = oneSelfFixture();
    const insert = f.db.prepare("INSERT INTO sf_os_proposals(proposal_id,kind,habit_text,evidence_quote,status,created_at) VALUES(?,?,?,?,'proposed',?)");
    for (let i = 0; i < 45; i++) insert.run(`pending-${i}`, "teaching", "h", "q", `2026-12-27T10:${String(i).padStart(2, "0")}:00Z`);
    insert.run("old-effective", "teaching", "h", "q", "2020-01-01T00:00:00Z");
    const port = { scopeId: "bot:superfish", propose: () => ({ status: "proposed" as const, proposalId: "x" }),
      decide: () => false, read: (id: string) => id === "old-effective"
        ? { status: "admitted", body: "旧的有效偏好", effective: true } : { status: "proposed", body: "", effective: false } } as never;
    const growth = new HomeGrowth(f.db, () => new Date().toISOString(), port);
    expect(growth.effective()).toContain("旧的有效偏好");
  });
});

describe("W3-self Y7 stable streaming and reset", () => {
  it("Y7: a split credential prefix is never published; after > length returns reset + full text, not BAD_CURSOR", async () => {
    const f = oneSelfFixture();
    const secret = ["s", "k", "-"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const gate = Promise.withResolvers<void>();
    const svc = new OneSelfService({ db: f.db, modelPort: async function* () {
      yield "开头 " + secret.slice(0, 12);
      await gate.promise;
      yield secret.slice(12) + " 结尾";
    } });
    const started = await svc.postChat({ message: "说一句话", stream: true });
    await sleep(30);
    const mid = svc.getChat(started.turnId).messages.find((m) => m.role === "assistant")!;
    expect(mid.text).not.toContain(secret.slice(0, 12));
    const midRow = f.db.prepare("SELECT text FROM sf_os_main_messages WHERE message_id=?").get(mid.messageId) as { text: string };
    expect(midRow.text).not.toContain(secret.slice(0, 12));
    gate.resolve();
    for (let i = 0; i < 200 && svc.getChat(started.turnId).state !== "completed"; i++) await sleep(10);
    const end = svc.getChat(started.turnId);
    expect(end.state).toBe("completed");
    const reply = end.messages.find((m) => m.role === "assistant")!;
    expect(reply.text).toContain("已脱敏");
    expect(reply.text).not.toContain(secret);
    const reset = svc.readStream(started.turnId, reply.text.length + 50);
    expect(reset).toMatchObject({ reset: true, after: 0, delta: reply.text, cursor: reply.text.length });
    expect(reset.revision).toBeGreaterThanOrEqual(1);
    svc.dispose();
  });
});

describe("W3-self Y8 portable merge accounting", () => {
  it("Y8: long record then short correction are both fully in <=1000-unit summary messages; mergedCount is real", () => {
    const f = oneSelfFixture();
    const svc = new OneSelfService({ db: f.db });
    f.db.prepare("INSERT INTO sf_os_portable_messages(message_id,role,text,created_at) VALUES(?,?,?,?)")
      .run("pm-long", "assistant", "长".repeat(1200), "2026-12-27T00:00:00Z");
    f.db.prepare("INSERT INTO sf_os_portable_messages(message_id,role,text,created_at) VALUES(?,?,?,?)")
      .run("pm-fix", "user", "更正：看第二段", "2026-12-27T00:00:01Z");
    const out = svc.mergePortableToMain();
    expect(out.mergedCount).toBe(2);
    expect(out.remainingCount).toBe(0);
    expect(out.truncated).toBe(false);
    const msgs = f.db.prepare("SELECT text FROM sf_os_main_messages WHERE kind='portable_summary' ORDER BY seq").all();
    expect(msgs.length).toBeGreaterThanOrEqual(2);
    expect(msgs.every((m) => String(m.text).length <= 1000)).toBe(true);
    expect(msgs.map((m) => String(m.text)).join("")).toContain("更正：看第二段");
    expect(Number(f.db.prepare("SELECT count(*) AS n FROM sf_os_portable_messages WHERE merged_to_main=1").get()?.n)).toBe(2);

    // A partial selection only marks covered rows; remainingCount tells the rest is still selectable.
    const f2 = oneSelfFixture();
    const svc2 = new OneSelfService({ db: f2.db });
    for (const [id, t] of [["a", "甲".repeat(30)], ["b", "乙".repeat(30)]] as const) {
      f2.db.prepare("INSERT INTO sf_os_portable_messages(message_id,role,text,created_at) VALUES(?,?,?,?)").run(id, "assistant", t, "2026-12-27T00:00:00Z");
    }
    const one = svc2.mergePortableToMain({ messageIds: ["a"] });
    expect(one).toMatchObject({ mergedCount: 1, remainingCount: 1 });
    expect(Number(f2.db.prepare("SELECT count(*) AS n FROM sf_os_portable_messages WHERE merged_to_main=1").get()?.n)).toBe(1);
    svc.dispose(); svc2.dispose();
  });
});
