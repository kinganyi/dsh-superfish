import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decideNudge, evaluateNudge, type NudgeInput } from "../src/app/self-continuity/continuity-policy";
import { createSelfContinuityRouter, SELF_CONTINUITY_PREFIX } from "../src/host/routes/self-continuity-routes";
import { ensureMigrations } from "../src/storage/migrator";
import { SelfContinuityStore } from "../src/storage/self-continuity-store";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";

const control = new URL("../src/storage/migrations/control/", import.meta.url);
const formal = readdirSync(control).filter(name => /^\d+_.+\.sql$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
const handoff = new URL("../migration-handoff/wb-k10/", import.meta.url);
const drafts = ["0074_v89_self_focus_and_promises.sql", "0075_v90_self_attention_budget.sql"]
  .filter(name => !formal.includes(name))
  .map(name => readFileSync(new URL(name + ".draft", handoff), "utf8"));
const actor = "human:owner";
const subjectId = "question:cover";
const nowIso = "2026-12-25T00:00:00.000Z";
const at = (minutes: number) => new Date(Date.parse(nowIso) + minutes * 60_000).toISOString();
const focus = { actor, subjectId, subjectKind: "question", title: "核对封面", sourceSurface: "home", lastEvidenceAt: nowIso } as const;
const nudge: NudgeInput = { subjectId, urgency: "normal", userBusy: false, nowIso };
const correction = { actor, subjectId, nowIso, correctionNote: "这只是讨论，还不用我定" };
const promise = { actor, content: "交来缩略图对比", sourceRef: "chat:brief#9", promiseId: "p1" };
let db: SqlDatabase;
let store: SelfContinuityStore;
let route: ReturnType<typeof createSelfContinuityRouter>;
function call(path: string, body?: unknown, isOwner = true) {
  return route({ method: body === undefined ? "GET" : "POST", path: SELF_CONTINUITY_PREFIX + path, body, isOwner });
}
function rule(id = subjectId) {
  return db.prepare("SELECT * FROM sf_self_attention_rules WHERE subject_id=?").get(id);
}

beforeEach(() => {
  db = openSqlite(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  // Legacy table rebuilds require the official migration runner, not direct concatenation of the control SQL.
  ensureMigrations(db, "control");
  for (const sql of drafts) inImmediateTx(db, () => db.exec(sql));
  store = new SelfContinuityStore(db);
  route = createSelfContinuityRouter({ store });
});
afterEach(() => {
  try {
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.isTransaction).toBe(false);
  } finally { db.close(); }
});

describe("control migration handoff", () => {
  it("executes every official control migration, only missing drafts, and creates all four tables and indexes", () => {
    expect(formal.length).toBeGreaterThan(0);
    expect(db.prepare("SELECT name FROM sf_migrations ORDER BY version").all().map(r => r.name)).toEqual(formal);
    const objects = db.prepare("SELECT name FROM sqlite_schema").all().map(r => r.name);
    expect(objects).toEqual(expect.arrayContaining(["sf_self_focus", "sf_self_promises", "sf_self_attention_rules",
      "sf_self_attention_events", "idx_sf_self_promises_open", "idx_sf_self_attention_recent", "idx_sf_self_attention_subject"]));
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  });

  it("rejects non-main pointers, broken states, contradictory outcomes and orphan events at the database boundary", () => {
    expect(() => db.exec("INSERT INTO sf_self_focus(focus_key,subject_kind,updated_at) VALUES ('pet','none','x')")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO sf_self_focus(focus_key,subject_kind,updated_at) VALUES ('main','grant','x')")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO sf_self_promises(promise_id,content,status,actor,created_at) VALUES ('p','x','kept','a','x')")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO sf_self_attention_rules(subject_id,suppress_count,updated_at) VALUES ('s',-1,'x')")).toThrow(/CHECK/);
    const insert = db.prepare(`INSERT INTO sf_self_attention_events(event_id,subject_id,decision,reason_code,actor,created_at)
      VALUES ('e','s','remind',?,'a','x')`);
    expect(() => insert.run("COOLDOWN_ACTIVE")).toThrow(/CHECK/);
    expect(() => insert.run("REMIND_ALLOWED")).toThrow(/FOREIGN KEY/);
  });
});

describe("one shared focus", () => {
  it("reads identical snapshots from home, pet and DSH after every change", () => {
    const surfaces = ["home", "pet", "dsh"] as const;
    const readers = surfaces.map(() => new SelfContinuityStore(db));
    expect(store.getFocus()).toMatchObject({ subjectKind: "none", revision: 0 });
    surfaces.forEach((sourceSurface, i) => {
      const result = readers[i].setFocus({ ...focus, sourceSurface, subjectId: `s${i}`, expectedRevision: i });
      expect(result).toMatchObject({ ok: true, revision: i + 1 });
      for (const reader of readers) expect(reader.getFocus()).toEqual({ subjectKind: "question", subjectId: `s${i}`,
        title: focus.title, lastEvidenceAt: nowIso, sourceSurface, revision: i + 1 });
    });
    expect(db.prepare("SELECT focus_key FROM sf_self_focus").all()).toEqual([{ focus_key: "main" }]);
  });

  it("rejects stale creates, overwrites and clears; clearing cannot recycle an old revision", () => {
    const conflict = { ok: false, code: "FOCUS_REVISION_CONFLICT" };
    expect(store.setFocus({ ...focus, expectedRevision: 1 })).toEqual(conflict);
    expect(store.setFocus({ ...focus, expectedRevision: 0 }).ok).toBe(true);
    expect(store.setFocus({ ...focus, expectedRevision: 0, title: "旧标题" })).toEqual(conflict);
    expect(store.clearFocus(actor, 0)).toEqual(conflict);
    expect(store.getFocus().title).toBe(focus.title);
    expect(store.clearFocus(actor, 1)).toMatchObject({ ok: true, revision: 2 });
    expect(store.getFocus()).toEqual({ subjectKind: "none", subjectId: null, lastEvidenceAt: null, title: null, sourceSurface: null, revision: 2 });
    expect(store.setFocus({ ...focus, expectedRevision: 1 })).toEqual(conflict);
    expect(store.setFocus(focus)).toMatchObject({ revision: 3 });
  });

  it("offers a return target only for an allowed reminder matching the current focus", () => {
    store.setFocus(focus);
    expect(evaluateNudge(db, nudge).bringBack).toEqual({ subjectKind: "question", subjectId });
    expect(store.evaluateNudge(nudge).bringBack).toBeUndefined();
    expect(store.evaluateNudge({ ...nudge, subjectId: "other" }).bringBack).toBeUndefined();
  });
});

describe("promise ledger", () => {
  it("retains provenance, orders dated commitments first and rejects duplicates without overwriting", () => {
    expect(store.addPromise(promise)).toEqual({ ok: true, promiseId: "p1", status: "open" });
    expect(store.addPromise({ ...promise, content: "替代" })).toEqual({ ok: false, code: "PROMISE_ALREADY_EXISTS" });
    store.addPromise({ ...promise, promiseId: "p2", dueAt: at(1) });
    expect(store.listOpenPromises()).toMatchObject([{ promiseId: "p2", dueAt: at(1) }, { ...promise, status: "open" }]);
  });

  it.each(["kept", "released"] as const)("settles once as %s and preserves the terminal state and source", status => {
    store.addPromise(promise);
    const result = status === "kept" ? store.markKept("p1", actor) : store.releasePromise("p1", actor);
    expect(result).toMatchObject({ ok: true, status });
    expect(store.markKept("p1", actor)).toEqual({ ok: false, code: "PROMISE_NOT_OPEN" });
    expect(store.releasePromise("p1", actor)).toEqual({ ok: false, code: "PROMISE_NOT_OPEN" });
    expect(store.listOpenPromises()).toEqual([]);
    expect(db.prepare("SELECT status,source_ref,resolved_at FROM sf_self_promises").get()).toEqual({
      status, source_ref: promise.sourceRef, resolved_at: expect.any(String),
    });
    expect(store.releasePromise("absent", actor)).toEqual({ ok: false, code: "PROMISE_NOT_FOUND" });
  });
});

describe("attention budget", () => {
  it("evaluates the full mute, DND, cooldown and busy priority matrix without touching storage", () => {
    for (const urgency of ["low", "normal", "high"] as const) {
      for (let flags = 0; flags < 16; flags++) {
        const [muted, dnd, cooling, busy] = [1, 2, 4, 8].map(bit => !!(flags & bit));
        const result = decideNudge({ ...nudge, urgency, userBusy: busy, doNotDisturbUntil: dnd ? at(1) : null },
          { mutedUntil: muted ? at(1) : null, cooldownUntil: cooling ? at(1) : null });
        const expected = muted ? "SUBJECT_MUTED_BY_USER" : dnd && urgency !== "high" ? "USER_DO_NOT_DISTURB"
          : cooling ? "COOLDOWN_ACTIVE" : busy && urgency === "low" ? "USER_BUSY_LOW_URGENCY" : "REMIND_ALLOWED";
        expect(result.reasonCode).toBe(expected);
        expect(result.decision).toBe(expected === "REMIND_ALLOWED" ? "remind" : "stay_silent");
        expect(result.reasonZh).toMatch(/\p{Script=Han}/u);
      }
    }
    expect(store.listRecentAttentionEvents()).toHaveLength(0);
  });

  it("lets urgent authorization cross global DND but never the subject cooldown", () => {
    const quiet = { ...nudge, doNotDisturbUntil: at(60) };
    expect(store.evaluateNudge(quiet)).toMatchObject({ decision: "stay_silent", reasonCode: "USER_DO_NOT_DISTURB" });
    expect(rule()).toMatchObject({ last_nudged_at: null, cooldown_until: null });
    expect(store.evaluateNudge({ ...quiet, urgency: "high" }).decision).toBe("remind");
    expect(store.evaluateNudge({ ...quiet, urgency: "high" }).reasonCode).toBe("COOLDOWN_ACTIVE");
    expect(store.listRecentAttentionEvents(3).map(r => r.reasonCode)).toEqual(["COOLDOWN_ACTIVE", "REMIND_ALLOWED", "USER_DO_NOT_DISTURB"]);
  });

  it.each([['low', 60], ['normal', 20], ['high', 5]] as const)("keeps %s on the original %i-minute window", (urgency, minutes) => {
    expect(store.evaluateNudge({ ...nudge, urgency }).decision).toBe("remind");
    expect(store.evaluateNudge({ ...nudge, urgency, nowIso: at(minutes - 1) }).reasonCode).toBe("COOLDOWN_ACTIVE");
    expect(rule()).toMatchObject({ last_nudged_at: nowIso, cooldown_until: at(minutes) });
    expect(store.evaluateNudge({ ...nudge, urgency, nowIso: at(minutes) }).decision).toBe("remind");
  });

  it("respects busy time for low urgency but allows normal and high, without sharing cooldowns between subjects", () => {
    const busy = { ...nudge, userBusy: true };
    expect(store.evaluateNudge({ ...busy, urgency: "low" }).reasonCode).toBe("USER_BUSY_LOW_URGENCY");
    expect(store.evaluateNudge(busy).decision).toBe("remind");
    expect(store.evaluateNudge({ ...busy, subjectId: "grant:2", urgency: "high" }).decision).toBe("remind");
  });

  it("honors a subject mute even for high urgency and compares timestamps by instant, not local spelling", () => {
    store.setMutedUntil({ subjectId, actor, nowIso, mutedUntil: "2026-12-24T19:05:00-05:00" });
    for (const urgency of ["low", "normal", "high"] as const) {
      expect(store.evaluateNudge({ ...nudge, urgency, doNotDisturbUntil: at(1) }).reasonCode).toBe("SUBJECT_MUTED_BY_USER");
    }
    expect(store.evaluateNudge({ ...nudge, subjectId: "other" }).decision).toBe("remind");
    expect(store.evaluateNudge({ ...nudge, nowIso: at(5), doNotDisturbUntil: at(5) }).decision).toBe("remind");
  });

  it("explains a correction immediately and still remembers it after the 24-hour protective cooldown", () => {
    expect(store.applyCorrection(correction)).toMatchObject({ ok: true, suppressCount: 1, cooldownUntil: at(1440) });
    expect(rule()).toMatchObject({ correction_note: correction.correctionNote, suppress_count: 1 });
    expect(store.evaluateNudge(nudge)).toMatchObject({ decision: "stay_silent", reasonCode: "RESPECTS_PRIOR_CORRECTION", reasonZh: expect.stringContaining("纠正") });
    expect(store.evaluateNudge({ ...nudge, urgency: "high", nowIso: at(1439) }).reasonCode).toBe("COOLDOWN_ACTIVE");
    expect(store.evaluateNudge({ ...nudge, urgency: "low", nowIso: at(1440) }).reasonCode).toBe("RESPECTS_PRIOR_CORRECTION");
    expect(store.listRecentAttentionEvents(1)[0].reasonZh).toContain("纠正");
    expect(store.evaluateNudge({ ...nudge, urgency: "high", nowIso: at(1440) }).decision).toBe("remind");
    expect(store.evaluateNudge({ ...nudge, nowIso: at(2000) }).reasonCode).toBe("RESPECTS_PRIOR_CORRECTION");
    expect(JSON.stringify(store.listRecentAttentionEvents())).not.toContain(correction.correctionNote);
  });

  it("clears only the correction and keeps a separate mute, even for the same subject and clock tick", () => {
    store.setMutedUntil({ ...correction, mutedUntil: at(5) });
    store.applyCorrection(correction);
    expect(store.evaluateNudge(nudge).reasonCode).toBe("SUBJECT_MUTED_BY_USER");
    expect(store.clearCorrection(correction).cleared).toBe(true);
    expect(store.clearCorrection(correction).cleared).toBe(false);
    expect(store.evaluateNudge(nudge).reasonCode).toBe("SUBJECT_MUTED_BY_USER");
    store.setMutedUntil({ ...correction, mutedUntil: null });
    expect(store.evaluateNudge(nudge).decision).toBe("remind");
  });

  it("restores an independent configured reminder deadline, even if cleared through a different store", () => {
    const configured = new SelfContinuityStore(db, { cooldownMinutes: { normal: 9 }, correctionCooldownMinutes: 30 });
    configured.evaluateNudge(nudge);
    expect(configured.applyCorrection(correction).cooldownUntil).toBe(at(30));
    store.clearCorrection({ subjectId, actor, nowIso: at(2) });
    expect(rule()?.cooldown_until).toBe(at(9));
    expect(store.evaluateNudge({ ...nudge, nowIso: at(8) }).reasonCode).toBe("COOLDOWN_ACTIVE");
    expect(store.evaluateNudge({ ...nudge, nowIso: at(9) }).decision).toBe("remind");
  });
});

describe("owner routes and atomic audit", () => {
  it("denies every POST before parsing the body, even with a truthy non-boolean identity", () => {
    for (const path of ["/focus", "/promises", "/promises/resolve", "/nudge/evaluate", "/corrections"]) {
      for (const isOwner of [false, "true" as unknown as boolean]) {
        const response = call(path, { ...nudge, isOwner: true, actor }, isOwner);
        expect(response).toMatchObject({ status: 403, body: { ok: false, data: null, error: { code: "OWNER_REQUIRED" } } });
        expect(JSON.stringify(response)).not.toMatch(/SQL|stack|sf_|SELECT|INSERT/i);
      }
    }
    expect(rule()).toBeUndefined();
    expect(store.getFocus().revision).toBe(0);
    expect(store.listOpenPromises()).toHaveLength(0);
  });

  it("uses trusted attribution for all eight routes, records conflicts and joins nudge traces to event ids", () => {
    const untrusted = { actor: "other", recordedBy: "other", onBehalfOf: "other", delegationRef: "other" };
    expect(call("/focus", { ...focus, ...untrusted }).status).toBe(200);
    expect(call("/focus").body.data).toMatchObject({ subjectId, revision: 1 });
    expect(call("/focus", { subjectKind: "none", expectedRevision: 0 }).status).toBe(409);
    expect(call("/focus", { subjectKind: "none", expectedRevision: 1 }).body.data).toMatchObject({ revision: 2, subjectKind: "none" });
    expect(call("/promises", { ...promise, ...untrusted }).status).toBe(200);
    expect(call("/promises").body.data).toMatchObject([{ actor, sourceRef: promise.sourceRef }]);
    expect(call("/promises/resolve", { promiseId: "p1", status: "kept" }).status).toBe(200);
    expect(call("/promises/resolve", { promiseId: "p1", status: "released" }).status).toBe(409);
    expect(call("/corrections", { ...correction, ...untrusted }).status).toBe(200);
    expect(call("/nudge/evaluate", { ...nudge, ...untrusted }).body.data).toMatchObject({ reasonCode: "RESPECTS_PRIOR_CORRECTION" });
    expect(call("/corrections", { subjectId, nowIso, action: "clear" }).status).toBe(200);
    expect(call("/nudge/evaluate", nudge).body.data).toMatchObject({ decision: "remind" });
    expect(call("/attention-log?limit=1").body.data).toEqual([expect.objectContaining({ actor, reasonCode: "REMIND_ALLOWED", reasonZh: expect.any(String) })]);
    const audits = db.prepare("SELECT * FROM sf_audit WHERE target_kind='self_continuity'").all();
    expect(audits).toHaveLength(10);
    expect(audits.filter(a => a.decision === "deny")).toHaveLength(2);
    for (const audit of audits) expect(audit).toMatchObject({ actor_id: actor, on_behalf_of: actor,
      recorded_by: "self-continuity", delegation_ref: `owner-direct:${audit.trace_id}` });
    expect(db.prepare("SELECT count(*) AS n FROM sf_self_attention_events e JOIN sf_audit a ON a.trace_id=e.event_id AND a.reason=e.reason_code").get()?.n).toBe(2);
  });

  it("rejects malformed values and foreign paths without creating a rule or reminder", () => {
    for (const invalid of [{ urgency: "urgent" }, { urgency: "constructor" }, { userBusy: 0 }, { nowIso: "2026-02-30T00:00:00Z" },
      { doNotDisturbUntil: "bad" }, { nowIso: "2026-12-25T08:00:00" }, { subjectId: ` ${subjectId}` }]) {
      expect(call("/nudge/evaluate", { ...nudge, ...invalid }).status).toBe(400);
    }
    expect(call("/focus", { ...focus, sourceSurface: "unknown" }).status).toBe(400);
    expect(call("/focus", { ...focus, expectedRevision: "0" }).status).toBe(400);
    expect(call("/promises/resolve", { promiseId: "p1", status: "open" }).status).toBe(400);
    expect(call("/corrections", { ...correction, correctionNote: " " }).status).toBe(400);
    expect(call("/attention-log?limit=101").status).toBe(400);
    expect(route({ method: "GET", path: SELF_CONTINUITY_PREFIX + "-other/focus", isOwner: true }).status).toBe(404);
    expect(rule()).toBeUndefined();
    expect(store.listRecentAttentionEvents()).toHaveLength(0);
  });

  it("rolls back both the event and the cooldown on an audit failure and exposes only fixed Chinese errors", () => {
    db.exec(`CREATE TEMP TRIGGER reject_audit BEFORE INSERT ON sf_audit BEGIN SELECT RAISE(ABORT, 'PRIVATE SQL TRACE'); END`);
    for (const result of [call("/nudge/evaluate", nudge), call("/focus", focus), call("/promises", promise), call("/corrections", correction)]) {
      expect(result).toEqual({ status: 500, body: { ok: false, data: null, error: { code: "INTERNAL_ERROR", message: "暂时无法处理，请稍后再试" } } });
    }
    expect(rule()).toBeUndefined();
    expect(store.listRecentAttentionEvents()).toHaveLength(0);
    expect(store.getFocus().revision).toBe(0);
    expect(store.listOpenPromises()).toHaveLength(0);
  });

  it("rolls back a stale rule update without emitting an attention event", () => {
    store.setMutedUntil({ actor, subjectId, nowIso, mutedUntil: at(1) });
    db.exec("CREATE TEMP TRIGGER ignore_change BEFORE UPDATE ON sf_self_attention_rules BEGIN SELECT RAISE(IGNORE); END");
    expect(call("/nudge/evaluate", nudge).status).toBe(500);
    expect(rule()?.suppress_count).toBe(0);
    expect(store.listRecentAttentionEvents()).toHaveLength(0);
  });
});
