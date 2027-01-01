/**
 * W2-B K6 — real three-stage partner provisioning saga (plan → commit → verify) and the
 * host-port adapters. All ports are in-memory fakes that return real ids / throw on demand.
 */
import { describe, expect, it, vi } from "vitest";
import {
  PartnerSagaService,
  type PartnerSagaPlanInput,
  type PartnerSagaPorts,
} from "../src/app/provisioning/partner-saga-service.ts";
import { createPartnerSagaPorts, createProvisioningPortsAdapter } from "../src/app/provisioning/ports-adapter.ts";

const T0 = "2026-12-27T10:00:00.000Z";

const INPUT: PartnerSagaPlanInput = {
  idempotencyKey: "w2b-partner-1",
  name: "新伙伴小蓝",
  responsibility: "负责整理会议纪要",
  projectKey: "proj_w2b",
  streamId: "line_w2b",
  role: "worker",
  runtime: { deviceId: "dev_local", agentId: "agent_dsh", model: "deepseek-flash" },
  actor: "human:owner",
  onBehalfOf: "human:owner",
  delegationRef: "tree-5b7e58b406032108/w2b-capability-forward@v1",
};

interface FakeEnv {
  readonly ports: PartnerSagaPorts;
  readonly createCalls: string[];
  readonly compensateCalls: Array<{ step: string; resourceId: string }>;
  readonly rows: Array<{ kind: string; id: string }>;
}

function fakeEnv(overrides: {
  failCreateAt?: "profile" | "session" | "membership";
  failCompensateAt?: "profile" | "session" | "membership";
  verifyExists?: boolean;
  previewOk?: boolean;
} = {}): FakeEnv {
  const createCalls: string[] = [];
  const compensateCalls: Array<{ step: string; resourceId: string }> = [];
  const rows: Array<{ kind: string; id: string }> = [];
  const fail = (step: string): never => { throw new Error(`fake ${step} failure`); };
  const port = (step: "profile" | "session" | "membership", field: "botId" | "sessionUid" | "membershipId", id: string) => ({
    create: async () => {
      createCalls.push(step);
      if (overrides.failCreateAt === step) fail(step);
      rows.push({ kind: step, id });
      return { id, createdNew: true };
    },
    compensate: async (input: { planId: string; idempotencyKey: string; resourceId: string }) => {
      compensateCalls.push({ step, resourceId: input.resourceId });
      if (overrides.failCompensateAt === step) fail(`compensate ${step}`);
    },
    verify: async () => overrides.verifyExists !== false,
  });
  const ports: PartnerSagaPorts = {
    ...(overrides.previewOk === false
      ? { preview: () => ({ ok: false, code: "PARTNER_SAGA_PREVIEW_FAILED", message: "模型不在可选列表" }) }
      : {}),
    profile: port("profile", "botId", "bot_real_1"),
    session: port("session", "sessionUid", "sess_real_1"),
    membership: port("membership", "membershipId", "member_real_1"),
  };
  return { ports, createCalls, compensateCalls, rows };
}

describe("W2-B K6 — PartnerSagaService three-stage flow", () => {
  it("success chain records real port ids and only writes the ready receipt after read-back", async () => {
    const env = fakeEnv();
    const service = new PartnerSagaService({ ports: env.ports, now: () => T0 });
    const planned = await service.plan(INPUT);
    expect(planned.ok).toBe(true);
    if (!planned.ok) return;
    expect(planned.plan.status).toBe("planned");
    expect(env.createCalls).toEqual([]);
    expect(env.rows).toEqual([]);

    const committed = await service.commit(planned.plan.planId);
    expect(committed.ok).toBe(true);
    if (committed.ok) expect(committed.status).toBe("committed");
    expect(env.createCalls).toEqual(["profile", "session", "membership"]);
    const committedView = service.get(planned.plan.planId)!;
    expect(committedView.steps.map((step) => [step.step, step.status, step.resourceId])).toEqual([
      ["profile", "succeeded", "bot_real_1"],
      ["session", "succeeded", "sess_real_1"],
      ["membership", "succeeded", "member_real_1"],
    ]);
    expect(committedView.receipt).toBeNull();

    const verified = await service.verify(planned.plan.planId);
    expect(verified.ok).toBe(true);
    if (verified.ok) {
      expect(verified.receipt).toMatchObject({
        status: "ready", botId: "bot_real_1", sessionUid: "sess_real_1", membershipId: "member_real_1",
      });
    }
    expect(service.get(planned.plan.planId)!.status).toBe("ready");
    expect(JSON.stringify(service.list())).not.toContain("superfish-managed");
  });

  it("step 2 failure compensates step 1 in reverse order, returns ok:false and leaves no fake row", async () => {
    const env = fakeEnv({ failCreateAt: "session" });
    const service = new PartnerSagaService({ ports: env.ports, now: () => T0 });
    const planned = await service.plan(INPUT);
    if (!planned.ok) throw new Error("plan should pass");

    const committed = await service.commit(planned.plan.planId);
    expect(committed.ok).toBe(false);
    if (!committed.ok) {
      expect(committed.code).toBe("PARTNER_SAGA_COMMIT_FAILED");
      expect(committed.unclearedResources).toEqual([]);
    }
    expect(env.compensateCalls).toEqual([{ step: "profile", resourceId: "bot_real_1" }]);
    expect(env.createCalls).toEqual(["profile", "session"]);
    expect(env.rows.some((row) => row.kind === "membership")).toBe(false);
    const after = service.get(planned.plan.planId)!;
    expect(after.status).toBe("rolled_back");
    expect(after.steps.map((step) => step.status)).toEqual(["compensated", "failed", "pending"]);
    expect(after.receipt).toBeNull();
    expect(JSON.stringify(service.list())).not.toContain("superfish-managed");
  });

  it("a failed compensation is reported truthfully as partial_rollback_failed with uncleared resources", async () => {
    const env = fakeEnv({ failCreateAt: "membership", failCompensateAt: "profile" });
    const service = new PartnerSagaService({ ports: env.ports, now: () => T0 });
    const planned = await service.plan(INPUT);
    if (!planned.ok) throw new Error("plan should pass");
    const committed = await service.commit(planned.plan.planId);
    expect(committed.ok).toBe(false);
    const after = service.get(planned.plan.planId)!;
    expect(after.status).toBe("partial_rollback_failed");
    expect(env.compensateCalls.map((call) => call.step)).toEqual(["session", "profile"]);
    expect(after.unclearedResources).toEqual([
      { step: "profile", resourceId: "bot_real_1", reason: "fake compensate profile failure" },
    ]);
    if (!committed.ok) {
      expect(committed.unclearedResources).toHaveLength(1);
      expect(committed.unclearedResources![0]!.step).toBe("profile");
    }
  });

  it("preview refusal saves no plan; invalid input is rejected; plan is idempotent by key", async () => {
    const refused = fakeEnv({ previewOk: false });
    const svc1 = new PartnerSagaService({ ports: refused.ports, now: () => T0 });
    const out = await svc1.plan(INPUT);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.code).toBe("PARTNER_SAGA_PREVIEW_FAILED");
    expect(svc1.list()).toHaveLength(0);

    const env = fakeEnv();
    const svc2 = new PartnerSagaService({ ports: env.ports, now: () => T0 });
    const invalid = await svc2.plan({ ...INPUT, name: "" });
    expect(invalid.ok).toBe(false);
    const first = await svc2.plan(INPUT);
    const again = await svc2.plan({ ...INPUT });
    expect(first.ok && again.ok).toBe(true);
    if (first.ok && again.ok) {
      expect(again.deduplicated).toBe(true);
      expect(again.plan.planId).toBe(first.plan.planId);
    }
  });

  it("verify fails when read-back reports missing; only real existing -> ready", async () => {
    const env = fakeEnv({ verifyExists: false });
    const service = new PartnerSagaService({ ports: env.ports, now: () => T0 });
    const planned = await service.plan(INPUT);
    if (!planned.ok) throw new Error("plan should pass");
    const committed = await service.commit(planned.plan.planId);
    expect(committed.ok).toBe(true);
    const verified = await service.verify(planned.plan.planId);
    expect(verified.ok).toBe(false);
    if (!verified.ok) {
      expect(verified.code).toBe("PARTNER_SAGA_VERIFY_FAILED");
      expect(verified.failedStep).toBe("profile");
    }
    expect(service.get(planned.plan.planId)!.status).toBe("verify_failed");
    expect(service.get(planned.plan.planId)!.receipt).toBeNull();
  });
});

describe("W2-B K6 — host port adapters", () => {
  it("createProvisioningPortsAdapter forwards to the real host calls and throws when a port is missing", async () => {
    const calls: unknown[] = [];
    const adapter = createProvisioningPortsAdapter({
      createProfile: (input) => { calls.push(input); return { botId: "bot_9", createdNew: true }; },
      ensureSession: (input) => { calls.push(input); return { sessionUid: "sess_9", createdNew: false }; },
      ensureMembership: (input) => { calls.push(input); return { membershipId: "mem_9" }; },
    });
    await expect(adapter.profile.createProfile({ sagaId: "s", idempotencyKey: "k", name: "n", responsibility: "r" }))
      .resolves.toEqual({ botId: "bot_9", createdNew: true });
    expect(calls).toHaveLength(1);
    expect(() => createProvisioningPortsAdapter({} as never)).toThrow("PARTNER_PROVISIONING_PORT_MISSING");
  });

  it("createPartnerSagaPorts runs the new three-stage flow end to end with fake host callbacks", async () => {
    const created: string[] = [];
    const ports = createPartnerSagaPorts({
      createProfile: () => { created.push("bot_h1"); return { botId: "bot_h1", createdNew: true }; },
      ensureSession: () => { created.push("sess_h1"); return { sessionUid: "sess_h1", createdNew: true }; },
      ensureMembership: () => { created.push("mem_h1"); return { membershipId: "mem_h1", createdNew: true }; },
      verifyProfile: () => true, verifySession: () => ({ exists: true }), verifyMembership: () => true,
    });
    const service = new PartnerSagaService({ ports, now: () => T0 });
    const out = await service.run({ ...INPUT, idempotencyKey: "w2b-adapter-1" });
    expect(out.ok).toBe(true);
    if (out.ok && "receipt" in out) {
      expect(out.receipt.botId).toBe("bot_h1");
      expect(out.receipt.sessionUid).toBe("sess_h1");
      expect(out.receipt.membershipId).toBe("mem_h1");
    }
    expect(created).toEqual(["bot_h1", "sess_h1", "mem_h1"]);
  });
});
