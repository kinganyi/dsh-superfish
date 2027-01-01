import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.js";
import {
  PartnerOnboardingSaga, type BotProfilePort, type MembershipPort, type SessionProvisionPort,
} from "../src/app/provisioning/partner-onboarding-saga.js";
import {
  RuntimePlacementPreview, type Placement, type PreviewInput,
} from "../src/app/provisioning/runtime-placement-preview.js";
import { createPartnerProvisioningRouter } from "../src/host/routes/partner-provisioning-routes.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const control = join(root, "src/storage/migrations/control");
const formal = readdirSync(control).filter(f => f.endsWith(".sql")).sort();
const drafts = ["0066_v81_partner_onboarding_saga.sql", "0067_v82_placement_preview_ledger.sql"];
const migrations = [
  ...formal.map(f => join(control, f)),
  ...drafts.filter(f => !formal.includes(f)).map(f => join(root, "migration-handoff/wb-k6", `${f}.draft`)),
].map(f => readFileSync(f, "utf8"));
const audit = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "panel", delegationRef: "test:provision" };
const key = "create / 伙伴 + 1";
const start = {
  ...audit, idempotencyKey: key, name: "小蓝", responsibility: "校对稿件", projectKey: "book", streamId: "copy",
  role: "worker", runtimeSpec: { device: "local", agent: "proof", model: "small" },
  draftTextToRestore: "  这是原稿。\r\n先给小组看，不要发送。 \n",
};
const instant = "2026-12-24T23:10:00.000Z";
const original = { device: "local", agent: "proof", model: "small", busy: false };
const pick: PreviewInput = {
  actor: audit.actor, scopeKey: "panel:1", mode: "session_override", targetSessionUids: ["a"],
  proposed: { device: "remote" }, currentBySession: { a: original },
};
const privatePath = "C:/private/provider/request";
const privateText = privatePath + " sk-" + "A".repeat(24);
const prefix = "/superfish/api/v3/provisioning";
let db: SqlDatabase;

beforeEach(() => {
  db = openSqlite(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const sql of migrations) db.exec(sql);
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

function fixture() {
  const calls: Array<[string, boolean | undefined]> = [];
  const resources = new Map<string, string>();
  const profile = vi.fn(async (input: Parameters<BotProfilePort["createProfile"]>[0]) => {
    calls.push(["profile", db.isTransaction]);
    const old = resources.get(input.idempotencyKey);
    if (old) return { botId: old, createdNew: false };
    const botId = `bot-${resources.size + 1}`;
    resources.set(input.idempotencyKey, botId);
    return { botId, createdNew: true };
  });
  const session = vi.fn(async (_input: Parameters<SessionProvisionPort["ensureSession"]>[0]) => {
    calls.push(["session", db.isTransaction]);
    return { sessionUid: "session-1", createdNew: true };
  });
  const membership = vi.fn(async (_input: Parameters<MembershipPort["ensureMembership"]>[0]) => {
    calls.push(["membership", db.isTransaction]);
    return { membershipId: "seat-1", createdNew: false };
  });
  const ports = {
    profile: { createProfile: profile }, session: { ensureSession: session }, membership: { ensureMembership: membership },
  };
  const saga = new PartnerOnboardingSaga(db, ports, () => instant);
  const apply = vi.fn((_uid: string, _patch: Partial<Placement>) => { calls.push(["apply", db.isTransaction]); });
  const defaults = vi.fn((_uid: string, _patch: Partial<Placement>) => { calls.push(["defaults", db.isTransaction]); });
  const clock = { ms: 1000 };
  const preview = new RuntimePlacementPreview(db, { now: () => clock.ms, applySessionConfig: apply, applyBotDefault: defaults });
  const route = createPartnerProvisioningRouter({ saga, preview });
  const post = (path: string, body: unknown) => route({ method: "POST", path: prefix + path, body, isOwner: true });
  return { saga, ports, profile, session, membership, resources, calls, preview, apply, defaults, clock, route, post };
}

const changes = () => db.prepare("SELECT * FROM sf_placement_changes ORDER BY rowid").all();
const status = (token: string) => db.prepare("SELECT status FROM sf_placement_previews WHERE preview_token=?").get(token)?.status;

it("applies all control migrations plus both ledgers, enforcing foreign keys and valid step states", async () => {
  expect(formal).toContain("0055_v70_binding_epoch.sql");
  expect(db.prepare("PRAGMA foreign_keys").get()).toMatchObject({ foreign_keys: 1 });
  const { saga, preview } = fixture();
  await saga.start(start);
  preview.applyPreview({ ...pick, previewToken: preview.preview(pick).previewToken });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(() => db.exec("UPDATE sf_partner_saga_events SET saga_id='unknown'")).toThrow(/FOREIGN KEY/i);
  expect(() => db.exec("UPDATE sf_placement_changes SET preview_token='unknown'")).toThrow(/FOREIGN KEY/i);
  expect(() => db.exec("UPDATE sf_partner_onboarding_sagas SET profile_step='other'")).toThrow(/CHECK/i);
});

describe("partner onboarding", () => {
  it("commits each step before the next port, forwards IDs, and restores the exact unsent draft", async () => {
    const { saga, calls, session, membership } = fixture();
    const view = await saga.start(start);
    expect(calls).toEqual([["profile", false], ["session", false], ["membership", false]]);
    expect(session).toHaveBeenCalledWith({ sagaId: view.sagaId, idempotencyKey: key, botId: "bot-1",
      name: start.name, runtimeSpec: start.runtimeSpec });
    expect(membership).toHaveBeenCalledWith({ sagaId: view.sagaId, botId: "bot-1", sessionUid: "session-1",
      projectKey: "book", streamId: "copy", role: "worker" });
    expect(view).toMatchObject({ status: "completed", currentStep: null, completedAt: instant, botId: "bot-1",
      sessionUid: "session-1", membershipId: "seat-1", draftTextToRestore: start.draftTextToRestore });
    expect(view.steps.map(s => [s.step, s.status, s.attemptCount, s.createdNew, s.lastStartedAt])).toEqual([
      ["profile", "succeeded", 1, true, instant], ["session", "succeeded", 1, true, instant],
      ["membership", "succeeded", 1, false, instant],
    ]);
    expect(saga.getByIdempotencyKey(key)).toEqual(view);
    expect(db.prepare("SELECT step FROM sf_partner_saga_events WHERE event_kind='succeeded' ORDER BY id").all())
      .toEqual([{ step: "profile" }, { step: "session" }, { step: "membership" }]);
  });

  it("does not replay completed work on duplicate start, resume or direct run", async () => {
    const { saga, profile, session, membership } = fixture();
    const view = await saga.start(start);
    expect(await saga.start({ ...start, name: "另一个名字" })).toEqual(view);
    expect(await saga.resumeByIdempotencyKey(key)).toEqual(view);
    expect(await saga.runNextSteps(view.sagaId)).toEqual(view);
    for (const port of [profile, session, membership]) expect(port).toHaveBeenCalledTimes(1);
  });

  it("retries session only after explicit resume and never recreates the profile", async () => {
    const { saga, ports, profile, session, membership } = fixture();
    session.mockRejectedValueOnce(new Error("timeout"));
    const failed = await saga.start(start);
    expect(failed).toMatchObject({ status: "needs_recovery", currentStep: "session", failedStep: "session",
      botId: "bot-1", sessionUid: null, draftTextToRestore: start.draftTextToRestore });
    expect(failed.steps.map(s => s.status)).toEqual(["succeeded", "failed", "pending"]);
    expect(await saga.start(start)).toEqual(failed);
    expect(membership).not.toHaveBeenCalled();
    const resumed = await new PartnerOnboardingSaga(db, ports).resumeByIdempotencyKey(key);
    expect(resumed).toMatchObject({ status: "completed", errorCode: null, failedStep: null });
    expect(resumed.steps.map(s => s.attemptCount)).toEqual([1, 2, 1]);
    expect(profile).toHaveBeenCalledTimes(1);
    expect(session).toHaveBeenCalledTimes(2);
    expect(session.mock.calls[0]).toEqual(session.mock.calls[1]);
    expect(membership).toHaveBeenCalledTimes(1);
  });

  it("records only a fixed error code in the view, ledger and failed event", async () => {
    const { saga, profile, session } = fixture();
    profile.mockRejectedValueOnce(new Error(privateText));
    const view = await saga.start(start);
    const row = db.prepare("SELECT * FROM sf_partner_onboarding_sagas").get();
    const events = db.prepare("SELECT * FROM sf_partner_saga_events ORDER BY id").all();
    expect(row).toMatchObject({ error_code: "STEP_PORT_FAILED", profile_step: "failed", status: "needs_recovery" });
    expect(events.at(-1)).toMatchObject({ event_kind: "failed", detail_json: expect.stringContaining("STEP_PORT_FAILED") });
    expect(JSON.stringify({ row, view, events })).not.toContain(privatePath);
    expect(JSON.stringify({ row, view, events })).not.toContain("A".repeat(24));
    expect(session).not.toHaveBeenCalled();
  });

  it("recovers a lost profile receipt after rollback using the original key and existing resource", async () => {
    const { saga, ports, profile, resources } = fixture();
    db.exec(`CREATE TEMP TRIGGER lose_receipt BEFORE INSERT ON sf_partner_saga_events
      WHEN NEW.step='profile' AND NEW.event_kind='succeeded' BEGIN SELECT RAISE(ABORT, 'lost receipt'); END;`);
    await expect(saga.start(start)).rejects.toThrow(/lost receipt/);
    expect(saga.getByIdempotencyKey(key)?.steps[0]).toMatchObject({ status: "in_progress", attemptCount: 1 });
    db.exec("DROP TRIGGER lose_receipt");
    const result = await new PartnerOnboardingSaga(db, ports).resumeByIdempotencyKey(key);
    expect(result.status).toBe("completed");
    expect(result.steps[0]).toMatchObject({ attemptCount: 2, createdNew: false, outputId: "bot-1" });
    expect(profile.mock.calls.map(([input]) => [input.sagaId, input.idempotencyKey])).toEqual([
      [result.sagaId, key], [result.sagaId, key],
    ]);
    expect(resources.size).toBe(1);
  });

  it("retries only membership and preserves the existing session", async () => {
    const { saga, profile, session, membership } = fixture();
    membership.mockRejectedValueOnce(new Error("unavailable"));
    expect(await saga.start(start)).toMatchObject({ currentStep: "membership", sessionUid: "session-1" });
    expect(await saga.resumeByIdempotencyKey(key)).toMatchObject({ status: "completed", membershipId: "seat-1" });
    expect(profile).toHaveBeenCalledTimes(1);
    expect(session).toHaveBeenCalledTimes(1);
    expect(membership).toHaveBeenCalledTimes(2);
    expect(membership.mock.calls[0]).toEqual(membership.mock.calls[1]);
  });

  it("cancels without deleting completed resources or retrying automatically", async () => {
    const { saga, membership, resources } = fixture();
    membership.mockRejectedValueOnce(new Error("paused"));
    await saga.start(start);
    const cancelled = saga.cancelSaga(key);
    expect(cancelled).toMatchObject({ status: "cancelled", retained: { botId: "bot-1", sessionUid: "session-1" } });
    expect(saga.cancelSaga(key)).toEqual(cancelled);
    expect((await saga.resumeByIdempotencyKey(key)).status).toBe("cancelled");
    expect(resources.get(key)).toBe("bot-1");
    expect(membership).toHaveBeenCalledTimes(1);
  });

  it("does not reset a live attempt on concurrent resume and retains a late receipt after cancel", async () => {
    const { saga, ports, profile, session } = fixture();
    let finish!: (result: { botId: string; createdNew: boolean }) => void;
    profile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = saga.start(start);
    const other = new PartnerOnboardingSaga(db, ports);
    expect((await other.start(start)).steps[0]?.status).toBe("in_progress");
    expect((await other.resumeByIdempotencyKey(key)).steps[0]?.attemptCount).toBe(1);
    expect(other.cancelSaga(key).retained).toEqual({});
    finish({ botId: "late", createdNew: true });
    expect(await pending).toMatchObject({ status: "cancelled", botId: "late", sessionUid: null });
    expect(other.cancelSaga(key).retained).toEqual({ botId: "late" });
    expect(profile).toHaveBeenCalledTimes(1);
    expect(session).not.toHaveBeenCalled();
  });

  it("fences an earlier reply once another attempt owns the step", async () => {
    const { saga, profile, session } = fixture();
    profile.mockImplementationOnce(async () => {
      db.exec("UPDATE sf_partner_onboarding_sagas SET profile_attempts=profile_attempts+1");
      return { botId: "old", createdNew: true };
    });
    const view = await saga.start(start);
    expect(view).toMatchObject({ botId: null, status: "running" });
    expect(view.steps[0]).toMatchObject({ status: "in_progress", attemptCount: 2 });
    expect(session).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sf_partner_saga_events WHERE event_kind='succeeded'").all()).toEqual([]);
  });
});

describe("runtime placement", () => {
  it("deduplicates targets, reports busy, unchanged and missing rows, and never switches in preview", () => {
    const { preview, apply } = fixture();
    const report = preview.preview({ ...pick, targetSessionUids: ["a", "b", "a", "c", "d"],
      currentBySession: { a: original, b: { ...original, busy: true }, c: { ...original, device: "remote" } } });
    expect(report).toMatchObject({ mode: "session_override", requireExplicitConfirm: false,
      scopeDescription: "只修改指定会话的运行位置，不改伙伴默认",
      summary: { targetCount: 4, effectiveCount: 1, skippedBusyCount: 1, blockedCount: 2 } });
    expect(report.items).toMatchObject([
      { sessionUid: "a", current: original, proposed: { device: "remote", agent: "proof", model: "small" }, willApply: true },
      { sessionUid: "b", willApply: false, skipReason: "会话正在工作中，本次保持不变" },
      { sessionUid: "c", willApply: false, skipReason: "设置未变化" },
      { sessionUid: "d", willApply: false, current: null },
    ]);
    expect(apply).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
  });

  it("hashes sorted sets and patches consistently, and consumes only once even during callback re-entry", () => {
    const { preview, apply, calls } = fixture();
    const input = { ...pick, targetSessionUids: ["b", "a", "a"], currentBySession: { a: original, b: original },
      proposed: { model: "large", device: "remote" } };
    const { previewToken } = preview.preview(input);
    const request = { ...input, targetSessionUids: ["a", "b"], proposed: { device: "remote", model: "large" }, previewToken };
    const nested: unknown[] = [];
    apply.mockImplementationOnce(() => { nested.push(preview.applyPreview(request)); });
    expect(preview.applyPreview(request)).toMatchObject({ ok: true, applied: ["a", "b"], skipped: [] });
    expect(nested).toEqual([{ ok: false, code: "PREVIEW_STALE_OR_CONSUMED" }]);
    expect(preview.applyPreview(request)).toEqual({ ok: false, code: "PREVIEW_STALE_OR_CONSUMED" });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([["apply", false]]);
    expect(status(previewToken)).toBe("consumed");
    expect(changes()).toMatchObject([{ applied_ok: 1 }, { applied_ok: 1 }]);
  });

  it("supersedes only the same scope (including the actor fallback) and returns a routed conflict", async () => {
    const { preview, post, apply } = fixture();
    const old = preview.preview(pick);
    const other = preview.preview({ ...pick, scopeKey: "other" });
    const latest = preview.preview(pick);
    expect(status(old.previewToken)).toBe("superseded");
    expect(status(other.previewToken)).toBe("active");
    expect(status(latest.previewToken)).toBe("active");
    expect(await post("/placement-preview/apply", { ...pick, ...audit, previewToken: old.previewToken }))
      .toMatchObject({ status: 409, body: { code: "PREVIEW_STALE_OR_CONSUMED" } });
    const { scopeKey: _scope, ...fallback } = pick;
    const first = preview.preview(fallback);
    preview.preview(fallback);
    expect(status(first.previewToken)).toBe("superseded");
    expect(apply).not.toHaveBeenCalled();
  });

  it.each([
    ["targets", { targetSessionUids: ["b"] }], ["device", { proposed: { device: "elsewhere" } }],
    ["agent", { proposed: { ...pick.proposed, agent: "other" } }], ["model", { proposed: { ...pick.proposed, model: "new" } }],
    ["mode", { mode: "bot_default" }], ["scope", { scopeKey: "other" }],
  ] as const)("permanently invalidates a changed %s selection", async (_field, delta) => {
    const { preview, post, apply, defaults } = fixture();
    const { previewToken } = preview.preview(pick);
    expect(await post("/placement-preview/apply", { ...pick, ...audit, previewToken, ...delta }))
      .toMatchObject({ status: 409, body: { ok: false, code: "PREVIEW_SELECTION_CHANGED" } });
    expect(status(previewToken)).toBe("superseded");
    expect(preview.applyPreview({ ...pick, previewToken })).toMatchObject({ code: "PREVIEW_STALE_OR_CONSUMED" });
    expect(apply).not.toHaveBeenCalled();
    expect(defaults).not.toHaveBeenCalled();
    expect(changes()).toHaveLength(0);
  });

  it("accepts the exact expiry boundary but rejects expired tokens even with a client time field", async () => {
    const { preview, apply, clock, post } = fixture();
    const first = preview.preview(pick);
    clock.ms += 60_000;
    expect(preview.applyPreview({ ...pick, previewToken: first.previewToken })).toMatchObject({ ok: true, applied: ["a"] });
    const { previewToken } = preview.preview(pick);
    clock.ms += 60_001;
    expect(await post("/placement-preview/apply", { ...pick, ...audit, previewToken, nowMs: 0 }))
      .toMatchObject({ status: 409, body: { code: "PREVIEW_EXPIRED" } });
    expect(status(previewToken)).toBe("expired");
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("rechecks busy state on apply, skips unchanged or absent sessions and needs true for busy changes", () => {
    const { preview, apply } = fixture();
    const input = { ...pick, targetSessionUids: ["a", "b", "c"], currentBySession: { a: original, b: original, c: original } };
    const live = { a: { ...original, busy: true }, b: { ...original, device: "remote" } };
    const result = preview.applyPreview({ ...input, previewToken: preview.preview(input).previewToken, currentBySession: live });
    expect(result).toMatchObject({ ok: true, applied: [], skipped: [
      { sessionUid: "a", reason: "会话正在工作中，本次保持不变" }, { sessionUid: "b", reason: "设置未变化" }, { sessionUid: "c" },
    ] });
    expect(apply).not.toHaveBeenCalled();
    expect(preview.applyPreview({ ...input, previewToken: preview.preview(input).previewToken, currentBySession: live,
      applyToBusy: true })).toMatchObject({ ok: true, applied: ["a"] });
    expect(apply).toHaveBeenCalledExactlyOnceWith("a", { device: "remote" });
    expect(live.a.device).toBe("local");
  });

  it("keeps partner defaults separate and requires a second explicit confirmation", () => {
    const { preview, apply, defaults } = fixture();
    const input = { ...pick, mode: "bot_default" as const };
    const report = preview.preview(input);
    expect(report).toMatchObject({ requireExplicitConfirm: true, scopeDescription: "将修改伙伴默认运行位置（需另行显式确认）" });
    const request = { ...input, previewToken: report.previewToken };
    expect(preview.applyPreview(request)).toEqual({ ok: false, code: "BOT_DEFAULT_CONFIRM_REQUIRED" });
    expect(status(report.previewToken)).toBe("active");
    expect(defaults).not.toHaveBeenCalled();
    expect(preview.applyPreview({ ...request, confirmBotDefault: true })).toMatchObject({ ok: true, applied: ["a"] });
    expect(defaults).toHaveBeenCalledExactlyOnceWith("a", pick.proposed);
    expect(apply).not.toHaveBeenCalled();
  });

  it("reports partial failure honestly, records individual receipts outside the port and redacts errors", async () => {
    const { preview, post, apply } = fixture();
    const input = { ...pick, ...audit, targetSessionUids: ["a", "b"], currentBySession: { a: original, b: original } };
    const { previewToken } = preview.preview(input);
    const observed: unknown[] = [];
    apply.mockImplementationOnce(() => {
      observed.push(db.isTransaction, status(previewToken), changes().map(row => row.note));
      throw new Error(privateText);
    });
    const result = await post("/placement-preview/apply", { ...input, previewToken });
    expect(observed).toEqual([false, "consumed", ["PENDING", "PENDING"]]);
    expect(result).toMatchObject({ status: 502, body: { ok: false, code: "PLACEMENT_APPLY_FAILED", applied: ["b"],
      skipped: [{ sessionUid: "a", reason: "运行位置更新失败" }] } });
    const rows = changes();
    expect(rows).toMatchObject([{ session_uid: "a", applied_ok: 0 }, { session_uid: "b", applied_ok: 1, note: null }]);
    expect(JSON.parse(String(rows[1]?.from_json))).toEqual(original);
    expect(JSON.parse(String(rows[1]?.to_json))).toEqual({ device: "remote", agent: "proof", model: "small" });
    expect(JSON.parse(String(rows[1]?.audit_json))).toMatchObject(audit);
    expect(JSON.stringify({ rows, result })).not.toContain(privatePath);
  });

  it("does not claim execution without a connected port or on a pending promise", () => {
    for (const service of [new RuntimePlacementPreview(db), new RuntimePlacementPreview(db, { applySessionConfig: async () => {} })]) {
      const { previewToken } = service.preview(pick);
      expect(service.applyPreview({ ...pick, previewToken })).toMatchObject({ ok: false, applied: [], skipped: [{ sessionUid: "a" }] });
    }
    expect(changes().map(row => row.applied_ok)).toEqual([0, 0]);
  });

  it("rolls back consumption if receipt reservation fails, without calling a port", () => {
    const { preview, apply } = fixture();
    const { previewToken } = preview.preview(pick);
    db.exec(`CREATE TEMP TRIGGER fail_reserve BEFORE INSERT ON sf_placement_changes BEGIN SELECT RAISE(ABORT, 'stop'); END;`);
    expect(() => preview.applyPreview({ ...pick, previewToken })).toThrow(/stop/);
    expect(status(previewToken)).toBe("active");
    expect(changes()).toHaveLength(0);
    expect(apply).not.toHaveBeenCalled();
  });

  it("refuses external work under an outer transaction and refuses a different preview actor", () => {
    const { preview, apply } = fixture();
    const { previewToken } = preview.preview(pick);
    expect(() => inImmediateTx(db, () => preview.applyPreview({ ...pick, previewToken }))).toThrow(/COMMITTED_STATE/);
    expect(preview.applyPreview({ ...pick, previewToken, actor: "different" })).toMatchObject({ code: "PREVIEW_STALE_OR_CONSUMED" });
    expect(status(previewToken)).toBe("active");
    expect(apply).not.toHaveBeenCalled();
  });
});

describe("owner routes", () => {
  const writes = ["/partner-saga/start", "/partner-saga/resume", "/partner-saga/cancel",
    "/placement-preview/preview", "/placement-preview/apply"];

  it("requires the host owner flag on every route, including reads", async () => {
    const { route, profile } = fixture();
    for (const path of [...writes, "/partner-saga/get", "/partner-saga?key=x"]) {
      const res = await route({ method: path.includes("?") ? "GET" : "POST", path: prefix + path,
        body: { ...start, ...pick, isOwner: true }, isOwner: false });
      expect(res.status).toBe(403);
    }
    expect(profile).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sf_placement_previews").all()).toEqual([]);
  });

  it("requires all four nonblank audit fields for all writes", async () => {
    const { post, profile } = fixture();
    for (const path of writes) {
      for (const field of Object.keys(audit)) {
        expect(await post(path, { ...start, ...pick, previewToken: "none", [field]: "  " }))
          .toMatchObject({ status: 400, body: { code: "AUDIT_REQUIRED" } });
      }
    }
    expect(profile).not.toHaveBeenCalled();
  });

  it("handles full owner flow, encoded lookup, explicit recovery and both read forms", async () => {
    const { route, post, session, membership } = fixture();
    session.mockRejectedValueOnce(new Error("timeout"));
    membership.mockRejectedValueOnce(new Error("busy"));
    const created = await post("/partner-saga/start", start);
    expect(created).toMatchObject({ status: 200, body: { status: "needs_recovery", currentStep: "session" } });
    expect(await route({ method: "GET", path: `${prefix}/partner-saga?key=${encodeURIComponent(key)}`, isOwner: true })).toEqual(created);
    expect(await post("/partner-saga/get", { key })).toEqual(created);
    expect(await post("/partner-saga/resume", { ...audit, key })).toMatchObject({ status: 200, body: { currentStep: "membership" } });
    expect(await post("/partner-saga/cancel", { ...audit, key })).toMatchObject({ status: 200, body: { status: "cancelled",
      retained: { botId: "bot-1", sessionUid: "session-1" } } });
    expect(await post("/placement-preview/preview", { ...pick, ...audit })).toMatchObject({ status: 200,
      body: { previewToken: expect.stringMatching(/^pv_/), summary: { effectiveCount: 1 } } });
  });

  it("rejects malformed requests without calling services and returns a fixed response for unexpected errors", async () => {
    const { post, saga } = fixture();
    expect((await post("/partner-saga/get", { key: "missing" })).status).toBe(404);
    expect((await post("/partner-saga/resume", { ...audit, key: "missing" })).status).toBe(404);
    expect((await post("/partner-saga/start", { ...start, runtimeSpec: [] })).status).toBe(400);
    expect((await post("/placement-preview/preview", { ...pick, ...audit, proposed: { other: "field" } })).status).toBe(400);
    expect((await post("/placement-preview/apply", { ...pick, ...audit, previewToken: "x", applyToBusy: "true" })).status).toBe(400);
    expect((await post("/unknown", {})).status).toBe(404);
    vi.spyOn(saga, "start").mockRejectedValueOnce(new Error(`SELECT internal FROM table; ${privateText}`));
    const response = await post("/partner-saga/start", start);
    expect(response).toEqual({ status: 500, body: { ok: false, code: "PROVISIONING_FAILED", message: "操作未完成，请先查看当前进度再重试" } });
    expect(JSON.stringify(response)).not.toMatch(/SELECT|private|stack/i);
  });
});
