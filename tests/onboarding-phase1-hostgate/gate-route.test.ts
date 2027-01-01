/**
 * Route-level contract for `src/host/routes/onboarding-phase1-gate.ts` through the real
 * `createPanelRequestHandler` dispatch chain (no database needed: the route only talks to the
 * injected `firstRunGate` port).
 */
import { describe, expect, it, vi } from "vitest";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type PanelRouteDeps,
  type WebServerPeerLike,
} from "../../src/host/panel-routes.ts";
import { EffectsOutbox } from "../../src/app/effects-outbox.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../src/app/onboarding/first-run-gate/index.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const PET: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };
const GATE_PATH = "/onboarding/phase1/first-run-gate";
const ALLOW_PATH = `${GATE_PATH}/allow`;

type GatePort = NonNullable<PanelRouteDeps["firstRunGate"]>;

interface PanelResponse {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

function handlerFor(
  gate?: GatePort,
  extra: Partial<PanelRouteDeps> = {},
): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    ctx: {},
    outbox: new EffectsOutbox(),
    ...(gate ? { firstRunGate: gate } : {}),
    ...extra,
  } as PanelRouteDeps);
}

async function call(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<PanelResponse> {
  let status = 0;
  let text = "";
  const req = {
    method,
    url: `${DEFAULT_PANEL_API_PREFIX}${path}`,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handler(req, res, peer);
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { status, body: parsed, text };
}

describe("onboarding phase1 first-run-gate routes", () => {
  it("GET returns the live port reading and 500 with a readable message when the port is missing or throws", async () => {
    let pending = true;
    const live = handlerFor({ readPending: () => pending, allowExplicit: () => ({ changed: true, pending: false }) });
    const first = await call(live, OWNER, "GET", GATE_PATH);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, data: { pending: true }, error: null });
    pending = false;
    const second = await call(live, OWNER, "GET", GATE_PATH);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ pending: false });

    const missing = handlerFor(undefined);
    const missingRes = await call(missing, OWNER, "GET", GATE_PATH);
    expect(missingRes.status).toBe(500);
    expect(missingRes.body.ok).toBe(false);
    expect(missingRes.body.error.code).toBe("FIRST_RUN_GATE_UNAVAILABLE");
    expect(missingRes.body.error.message.length).toBeGreaterThan(0);

    const leakedPath = "I:\\Users\\secret\\control.sqlite";
    const throwing = handlerFor({
      readPending: () => {
        throw new Error(`settings KV unavailable at ${leakedPath} (SQLITE_BUSY)`);
      },
      allowExplicit: () => ({ changed: true, pending: false }),
    });
    const throwingRes = await call(throwing, OWNER, "GET", GATE_PATH);
    expect(throwingRes.status).toBe(500);
    expect(throwingRes.body.ok).toBe(false);
    expect(throwingRes.body.error.code).toBe("FIRST_RUN_GATE_READ_FAILED");
    expect(typeof throwingRes.body.error.message).toBe("string");
    expect(throwingRes.body.error.message.length).toBeGreaterThan(0);
    expect(throwingRes.body.error.message).toMatch(/[\u4e00-\u9fff]/);
    expect(throwingRes.body.error.message).not.toContain(leakedPath);
    expect(throwingRes.body.error.message).not.toContain("Users\\secret");
    expect(throwingRes.body.error.message).not.toContain("control.sqlite");
    expect(throwingRes.body.error.message).not.toContain("SQLITE_BUSY");

    const nonBoolean = handlerFor({
      readPending: () => "yes" as unknown as boolean,
      allowExplicit: () => ({ changed: true, pending: false }),
    });
    const nonBooleanRes = await call(nonBoolean, OWNER, "GET", GATE_PATH);
    expect(nonBooleanRes.status).toBe(500);
    expect(nonBooleanRes.body.ok).toBe(false);
    expect(nonBooleanRes.body.error.code).toBe("FIRST_RUN_GATE_READ_INVALID");
  });

  it("POST accepts only the two explicit whitelist triggers and returns the real port outcome", async () => {
    const allowExplicit = vi.fn(async (trigger: string) => ({
      changed: true,
      pending: false as const,
      record: { pending: false as const, allowedBy: trigger },
    }));
    const handler = handlerFor({
      readPending: () => true,
      allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
    });

    for (const trigger of [
      FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    ]) {
      const res = await call(handler, OWNER, "POST", ALLOW_PATH, { trigger });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data).toMatchObject({ pending: false, changed: true });
      expect(res.body.data.record).toMatchObject({ allowedBy: trigger });
    }
    expect(allowExplicit.mock.calls).toEqual([
      [FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask],
      [FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground],
    ]);
  });

  it("rejects close / dismiss / intro / empty / non-whitelist triggers with 400 and never calls the port", async () => {
    const allowExplicit = vi.fn();
    const handler = handlerFor({
      readPending: () => true,
      allowExplicit: allowExplicit as unknown as GatePort["allowExplicit"],
    });
    const badBodies: unknown[] = [
      undefined,
      {},
      { trigger: "" },
      { trigger: "   " },
      { trigger: "close" },
      { trigger: "dismiss" },
      { trigger: "intro" },
      { trigger: "intro_close" },
      { trigger: "skip" },
      { trigger: "dont-show" },
      { trigger: "onboarding.close" },
      { trigger: "onboarding.dismiss" },
      { trigger: "onboarding.intro" },
      { trigger: "onboarding.skip" },
      { trigger: "onboarding.start_task " },
      { trigger: " onboarding.start_task" },
      { trigger: "ONBOARDING.START_TASK" },
      { trigger: "onboarding.other" },
      { trigger: 1 },
      { trigger: true },
      { trigger: null },
      { trigger: ["onboarding.start_task"] },
      { trigger: { id: "onboarding.start_task" } },
    ];
    for (const body of badBodies) {
      const res = await call(handler, OWNER, "POST", ALLOW_PATH, body);
      expect(res.status, `body=${JSON.stringify(body)}`).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.data).toBeNull();
      expect(res.body.error.code).toBe("FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED");
      expect(typeof res.body.error.message).toBe("string");
      expect(res.body.error.message.length).toBeGreaterThan(0);
    }
    expect(allowExplicit).not.toHaveBeenCalled();
  });

  it("maps port failures honestly (500 on throw / invalid outcome, 400 on trigger rejection) and never fakes success", async () => {
    const leakedPath = "I:\\Users\\secret\\control.sqlite";
    const throwing = handlerFor({
      readPending: () => true,
      allowExplicit: async () => {
        throw new Error(`sqlite is busy: ${leakedPath}`);
      },
    });
    const failed = await call(throwing, OWNER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(failed.status).toBe(500);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.data).toBeNull();
    expect(failed.body.error.code).toBe("FIRST_RUN_GATE_ALLOW_FAILED");
    expect(typeof failed.body.error.message).toBe("string");
    expect(failed.body.error.message.length).toBeGreaterThan(0);
    expect(failed.body.error.message).toMatch(/[\u4e00-\u9fff]/);
    expect(failed.body.error.message).not.toContain(leakedPath);
    expect(failed.body.error.message).not.toContain("Users\\secret");
    expect(failed.body.error.message).not.toContain("control.sqlite");
    expect(failed.body.error.message).not.toContain("sqlite is busy");

    // A short errno code may stay as a safe identifier but never with a path or raw handle text.
    const errnoThrowing = handlerFor({
      readPending: () => true,
      allowExplicit: async () => {
        throw new Error(`EPERM: operation not permitted, open '${leakedPath}'`);
      },
    });
    const errnoRes = await call(errnoThrowing, OWNER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(errnoRes.status).toBe(500);
    expect(errnoRes.body.error.code).toBe("FIRST_RUN_GATE_ALLOW_FAILED");
    expect(errnoRes.body.error.message).not.toContain(leakedPath);
    expect(errnoRes.body.error.message).not.toContain("operation not permitted");
    expect(errnoRes.body.error.message).toMatch(/[\u4e00-\u9fff]/);

    const rejecting = handlerFor({
      readPending: () => true,
      allowExplicit: async () => {
        throw Object.assign(new Error("explicit trigger required"), {
          code: "FIRST_RUN_GATE_TRIGGER_NOT_EXPLICIT",
        });
      },
    });
    const rejected = await call(rejecting, OWNER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.ok).toBe(false);
    expect(rejected.body.error.code).toBe("FIRST_RUN_GATE_TRIGGER_NOT_EXPLICIT");
    expect(typeof rejected.body.error.message).toBe("string");
    expect(rejected.body.error.message).toMatch(/[\u4e00-\u9fff]/);

    for (const bogus of [
      null,
      { changed: true, pending: true },
      { changed: "yes", pending: false },
      { pending: false },
    ]) {
      const invalid = handlerFor({
        readPending: () => true,
        allowExplicit: async () => bogus as never,
      });
      const res = await call(invalid, OWNER, "POST", ALLOW_PATH, {
        trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      });
      expect(res.status).toBe(500);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FIRST_RUN_GATE_RESUME_INVALID");
    }

    const missing = handlerFor(undefined);
    const unavailable = await call(missing, OWNER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(unavailable.status).toBe(500);
    expect(unavailable.body.ok).toBe(false);
    expect(unavailable.body.error.code).toBe("FIRST_RUN_GATE_UNAVAILABLE");
  });

  it("returns 405 for unsupported methods on the two known paths", async () => {
    const allowExplicit = vi.fn(() => ({ changed: true, pending: false as const }));
    const handler = handlerFor({ readPending: () => true, allowExplicit });
    const getAllow = await call(handler, OWNER, "GET", ALLOW_PATH);
    expect(getAllow.status).toBe(405);
    expect(getAllow.body.ok).toBe(false);
    expect(getAllow.body.error.code).toBe("METHOD_NOT_ALLOWED");

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await call(handler, OWNER, method, GATE_PATH);
      expect(res.status, method).toBe(405);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("METHOD_NOT_ALLOWED");
    }
    expect(allowExplicit).not.toHaveBeenCalled();
  });

  it("enforces the owner gate before reading or allowing anything", async () => {
    const readPending = vi.fn(() => true);
    const allowExplicit = vi.fn(async () => ({ changed: true, pending: false as const }));
    const handler = handlerFor({ readPending, allowExplicit });

    const petGet = await call(handler, PET, "GET", GATE_PATH);
    expect(petGet.status).toBe(403);
    const petPost = await call(handler, PET, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(petPost.status).toBe(403);

    // No peer + no allowUnauthenticatedLocalOwner: GET reaches the route's requireOwner and is denied.
    const anonGet = await call(handler, undefined, "GET", GATE_PATH);
    expect(anonGet.status).toBe(403);
    const anonPost = await call(handler, undefined, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(anonPost.status).toBe(403);

    expect(readPending).not.toHaveBeenCalled();
    expect(allowExplicit).not.toHaveBeenCalled();

    const ok = await call(handler, OWNER, "GET", GATE_PATH);
    expect(ok.status).toBe(200);
    expect(readPending).toHaveBeenCalledTimes(1);
  });
});
