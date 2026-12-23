import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPANION_CONSTITUTION_VERSION,
  CompanionSelfError,
  type CompanionSelfContent,
  type CompanionSelfRevision,
} from "../src/domain/companion-self.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  COMPANION_SELF_CAPABILITY_ACTIONS,
  CompanionSelfService,
  companionSelfErrorMessage,
  type CompanionSelfActResult,
  type CompanionSelfCapabilityAction,
  type IssuedCompanionSelfCapability,
} from "../src/app/companion-self-service.ts";
import { CompanionActionCapabilityStore } from "../src/storage/companion-action-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { tryHandleCompanionSelfRoutes } from "../src/host/routes/companion-self-routes.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { RouteContext, WebServerPeerLike } from "../src/host/route-helpers.ts";

const OWNER = "owner";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-self-ui-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = "2026-12-21T00:00:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    advanceSeconds(seconds: number): void {
      ms += seconds * 1000;
    },
    ms: () => ms,
  };
}
type Clock = ReturnType<typeof makeClock>;

function makeContent(overrides: Partial<CompanionSelfContent> = {}): CompanionSelfContent {
  return {
    expression: "先说结论，再补必要依据。",
    personality: "安静、好奇，尊重不同节奏。",
    workPrinciples: "先核实再陈述；不确定时如实说明。",
    relationshipBoundaries: "尊重主人的决定、隐私与时间，不替主人作决定。",
    ...overrides,
  };
}

interface Fixture {
  readonly dir: string;
  readonly db: SqlDatabase;
  readonly clock: Clock;
  readonly selfStore: CompanionSelfStore;
  readonly actionStore: CompanionActionCapabilityStore;
  readonly service: CompanionSelfService;
}

function openFixture(tag = "svc"): Fixture {
  const dir = tempDir(tag);
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => db.close());
  const clock = makeClock();
  const selfStore = new CompanionSelfStore(db, { ownerId: OWNER, now: clock.now });
  const actionStore = new CompanionActionCapabilityStore(db, { ownerId: OWNER, now: clock.now });
  const service = new CompanionSelfService({ selfStore, actionStore, ownerId: OWNER });
  return { dir, db, clock, selfStore, actionStore, service };
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
    expect(result.message).not.toContain("SQLITE");
    expect(result.message).not.toContain("cac1_");
  }
}

function rowCount(db: SqlDatabase, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return Number(row?.n ?? 0);
}

function revisionCount(f: Fixture): number {
  return f.selfStore.list({ limit: 500 }).length;
}

function draftOk(f: Fixture, content = makeContent(), expectedHeadRevision = f.selfStore.getHeadRevision()): CompanionSelfRevision {
  return okData(f.service.createOwnerDraft({ content, expectedHeadRevision }));
}

function issueOk(f: Fixture, input: Record<string, unknown>): IssuedCompanionSelfCapability {
  return okData(f.service.issueCapability(input));
}

function actInput(
  issued: IssuedCompanionSelfCapability,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    capabilityToken: issued.token,
    action: issued.action,
    targetId: issued.target.id,
    targetRevision: issued.target.revision,
    ...overrides,
  };
}

function actOk(f: Fixture, issued: IssuedCompanionSelfCapability, extra: Record<string, unknown> = {}): CompanionSelfActResult {
  return okData(f.service.act(actInput(issued, extra)));
}

function activateDraft(f: Fixture, content = makeContent()): { draft: CompanionSelfRevision; issued: IssuedCompanionSelfCapability; active: CompanionSelfRevision } {
  const draft = draftOk(f, content);
  const issued = issueOk(f, {
    action: "self_revision.activate",
    targetId: draft.id,
    targetRevision: draft.version,
  });
  const active = actOk(f, issued).revision;
  return { draft, issued, active };
}

function proposeOk(f: Fixture, overrides: Partial<CompanionSelfContent> = {}): CompanionSelfRevision {
  const companion = { kind: "companion_model", id: f.selfStore.getIdentity().id } as const;
  return okData(f.selfStore.proposeCompanionRevision({
    actor: companion,
    expectedHeadRevision: f.selfStore.getHeadRevision(),
    content: makeContent({
      expression: "她提议的表达：少用术语，先给结论。",
      ...overrides,
    }),
  }));
}

// ── Route-level harness with a fake trusted owner context ────────────────────────────────────
interface CapturedResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

async function dispatchRoute(
  f: Fixture,
  method: string,
  subpath: string,
  body: Record<string, unknown> = {},
  opts: { readonly isOwner?: boolean; readonly includeService?: boolean } = {},
): Promise<{ handled: boolean; response: CapturedResponse | null }> {
  const isOwner = opts.isOwner !== false;
  let response: CapturedResponse | null = null;
  const deny = (): void => {
    response = { status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "owner only" } };
  };
  const deps: Record<string, unknown> = { engine: {}, outbox: {} };
  if (opts.includeService !== false) deps.companionSelf = f.service;
  const seg = subpath.split("/").filter(Boolean);
  const rctx = {
    method,
    subpath: `/${seg.join("/")}`,
    seg,
    sp: new URLSearchParams(),
    isOwner,
    deps,
    engine: {},
    outbox: {},
    req: {},
    res: { destroyed: false },
    peer: undefined,
    readJsonBody: async () => ({ ok: true, body, rawText: JSON.stringify(body) }),
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: CapturedResponse["error"]) => {
      response = { status, ok, data, error };
    },
    requireOwner: () => {
      if (!isOwner) {
        deny();
        return false;
      }
      return true;
    },
    denyOwnerRequired: deny,
  } as unknown as RouteContext;
  const handled = await tryHandleCompanionSelfRoutes(rctx);
  return { handled, response };
}

// ── Real panel handler harness: verifies peer auth gate + no-store headers ───────────────────
interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

function panelFor(service: CompanionSelfService | undefined, allowLocal = false): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionSelf: service } : {}),
    allowUnauthenticatedLocalOwner: allowLocal,
  } as never);
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = {
    method,
    url,
    headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };

function allRevisionJson(f: Fixture): string {
  return JSON.stringify(f.service.snapshot());
}

function capabilityRows(f: Fixture): number {
  return rowCount(f.db, "sf_companion_action_capabilities");
}

// ── Service: snapshot + draft ────────────────────────────────────────────────────────────────
describe("CompanionSelfService — snapshot and inert owner drafts", () => {
  it("S01: fresh snapshot exposes read-only constitution, identity, safe fallback and capabilities without tokens", () => {
    const f = openFixture("snap");
    const snap = f.service.snapshot();
    expect(snap.identity.ownerId).toBe(OWNER);
    expect(snap.identity.id).not.toBe(OWNER);
    expect(snap.constitution.version).toBe(COMPANION_CONSTITUTION_VERSION);
    expect(snap.constitution.immutable).toBe(true);
    expect(snap.constitution.clauses).toHaveLength(7);
    expect(snap.activeRevision).toBeNull();
    expect(snap.activeRevisionId).toBeNull();
    expect(snap.activeVersion).toBeNull();
    expect(snap.headRevision).toBe(0);
    expect(snap.effective.source).toBe("safe_fallback");
    expect(snap.revisions).toEqual([]);
    expect(snap.pendingDrafts).toEqual([]);
    expect(snap.pendingProposals).toEqual([]);
    expect(snap.capabilities).toEqual([...COMPANION_SELF_CAPABILITY_ACTIONS]);
    const serialized = JSON.stringify(snap);
    expect(serialized).not.toContain("cac1_");
    expect(serialized).not.toContain("token_hash");
    expect(serialized).not.toContain("capabilityToken");
    expect(Object.keys(snap)).not.toContain("token");
  });

  it("S02: owner draft is inert; snapshot lists it, and actor/ownerId/activate root fields are rejected with zero writes", () => {
    const f = openFixture("draft");
    const draft = f.service.createOwnerDraft({
      content: makeContent(),
      expectedHeadRevision: 0,
      note: "初次整理",
    });
    expect(draft.ok).toBe(true);
    if (!draft.ok) return;
    expect(draft.data.status).toBe("draft");
    expect(draft.data.authorKind).toBe("owner");
    expect(draft.data.proposedBy).toBe(OWNER);
    expect(draft.data.approvedBy).toBeNull();
    expect(draft.data.reviewedBy).toBeNull();
    expect(f.selfStore.getActive()).toBeNull();
    const snap = f.service.snapshot();
    expect(snap.headRevision).toBe(1);
    expect(snap.revisions).toHaveLength(1);
    expect(snap.pendingDrafts.map((row) => row.id)).toEqual([draft.data.id]);

    expectFail(f.service.createOwnerDraft({
      content: makeContent(),
      expectedHeadRevision: 1,
      activate: true,
    } as never), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent(),
      expectedHeadRevision: 1,
      actor: { kind: "owner", id: "other-owner" },
    } as never), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent(),
      expectedHeadRevision: 1,
      ownerId: "other-owner",
    } as never), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent(),
      expectedHeadRevision: 0,
    }), "SELF_CONFLICT");
    expect(revisionCount(f)).toBe(1);
    expect(f.selfStore.getActive()).toBeNull();
    expect(capabilityRows(f)).toBe(0);
  });

  it("S03: content is limited to the four validated fields; unknown keys, control characters and oversize are rejected", () => {
    const f = openFixture("content");
    expectFail(f.service.createOwnerDraft({
      content: { ...makeContent(), role: "admin" },
      expectedHeadRevision: 0,
    }), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent({ expression: "清晰\u202e反转" }),
      expectedHeadRevision: 0,
    }), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent({ expression: "x".repeat(1001) }),
      expectedHeadRevision: 0,
    }), "SELF_INVALID");
    expectFail(f.service.createOwnerDraft({
      content: makeContent({ workPrinciples: "y".repeat(2001) }),
      expectedHeadRevision: 0,
    }), "SELF_INVALID");
    expect(revisionCount(f)).toBe(0);
    expect(rowCount(f.db, "sf_companion_action_capabilities")).toBe(0);
  });

  it("S04: service refuses a non-owner binding and the self identity cannot be rebound to another owner", () => {
    const f = openFixture("binding");
    expect(() => new CompanionSelfService({
      selfStore: f.selfStore,
      actionStore: f.actionStore,
      ownerId: "other-owner",
    })).toThrowError(/owner=owner/);
    expect(() => new CompanionSelfStore(f.db, { ownerId: "other-owner" })).toThrowError(CompanionSelfError);
    expect(f.selfStore.getIdentity().ownerId).toBe(OWNER);
  });
});

// ── Capability issue / consume / apply ───────────────────────────────────────────────────────
describe("CompanionSelfService — short-lived bound capability then apply", () => {
  it("C01: issue binds one action + revision id + opaque binding with default 120s TTL; plaintext token is never persisted or listed", () => {
    const f = openFixture("issue");
    const draft = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    expect(issued.token).toMatch(/^cac1_/);
    expect(issued.action).toBe("self_revision.activate");
    expect(issued.target.kind).toBe("self_revision");
    expect(issued.target.id).toBe(draft.id);
    expect(issued.target.revision).not.toBe(draft.id);
    expect(issued.expiresAt).toBe(new Date(f.clock.ms() + 120_000).toISOString());
    const rows = f.db.prepare("SELECT * FROM sf_companion_action_capabilities").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toBe(sha256Hex(issued.token));
    expect(JSON.stringify(rows[0])).not.toContain(issued.token);
    const view = f.actionStore.get(issued.capabilityId);
    expect(view?.action).toBe("self_revision.activate");
    expect(view?.target.id).toBe(draft.id);
    const viewJson = JSON.stringify(view);
    expect(viewJson).not.toContain(issued.token);
    expect(viewJson).not.toContain(sha256Hex(issued.token));
    expect(viewJson).not.toContain("token_hash");
    expect(JSON.stringify(f.actionStore.list())).not.toContain(issued.token);
    expect(JSON.stringify(f.actionStore.listAudit())).not.toContain(issued.token);
    expect(JSON.stringify(f.service.snapshot())).not.toContain(issued.token);
    expect(JSON.stringify(f.service.snapshot())).not.toContain(sha256Hex(issued.token));
  });

  it("C02: issue rejects stale revision, wrong state, invalid TTL and non-whitelisted actions with zero capability rows", () => {
    const f = openFixture("issue-negative");
    const draft = draftOk(f);
    expectFail(f.service.issueCapability({
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version + 1,
    }), "SELF_CONFLICT");
    expectFail(f.service.issueCapability({
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version, ttlSeconds: 301,
    }), "CAPABILITY_INVALID");
    expectFail(f.service.issueCapability({
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version, ttlSeconds: 0,
    }), "CAPABILITY_INVALID");
    expectFail(f.service.issueCapability({
      action: "self_revision.reject", targetId: draft.id, targetRevision: draft.version,
    }), "SELF_CONFLICT");
    expectFail(f.service.issueCapability({
      action: "self_revision.create_owner", targetId: draft.id, targetRevision: draft.version,
    }), "CAPABILITY_INVALID");
    const proposal = proposeOk(f);
    expectFail(f.service.issueCapability({
      action: "self_revision.activate", targetId: proposal.id, targetRevision: proposal.version,
    }), "SELF_CONFLICT");
    expectFail(f.service.issueCapability({
      action: "self_revision.rollback", targetId: draft.id, targetRevision: f.selfStore.getHeadRevision(),
    }), "SELF_CONFLICT");
    expect(capabilityRows(f)).toBe(0);
    expect(f.selfStore.getActive()).toBeNull();
  });

  it("C03: owner draft → issue activate → act makes it active with owner attribution and updated snapshot", () => {
    const f = openFixture("activate");
    const draft = draftOk(f, makeContent({ expression: "先结论后依据，保持克制。" }));
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    const acted = actOk(f, issued, { note: "主人确认启用" });
    expect(acted.action).toBe("self_revision.activate");
    expect(acted.capabilityId).toBe(issued.capabilityId);
    expect(acted.revision).toMatchObject({
      id: draft.id,
      status: "active",
      approvedBy: OWNER,
      reviewedBy: OWNER,
      decisionNote: "主人确认启用",
      authorKind: "owner",
      version: draft.version + 1,
    });
    expect(acted.revision.activatedAt).not.toBeNull();
    const snap = f.service.snapshot();
    expect(snap.activeRevisionId).toBe(draft.id);
    expect(snap.activeVersion).toBe(draft.version + 1);
    expect(snap.activeRevision?.id).toBe(draft.id);
    expect(snap.effective.source).toBe("active");
    expect(snap.effective.content.expression).toBe("先结论后依据，保持克制。");
    expect(snap.pendingDrafts).toEqual([]);
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("consumed");
    expect(f.actionStore.listAudit(issued.capabilityId).map((event) => event.event)).toEqual(["issued", "consumed"]);
    expect(allRevisionJson(f)).not.toContain(issued.token);
  });

  it("C04: replaying the consumed token yields CAPABILITY_ALREADY_USED and zero further writes", () => {
    const f = openFixture("replay");
    const { draft, issued } = activateDraft(f);
    const activeBefore = f.selfStore.getActive();
    expect(activeBefore).not.toBeNull();
    const replay = f.service.act(actInput(issued));
    expectFail(replay, "CAPABILITY_ALREADY_USED");
    expect(f.selfStore.getActive()).toEqual(activeBefore);
    expect(revisionCount(f)).toBe(1);
    expect(f.selfStore.list({ status: "active" })).toHaveLength(1);
    expect(f.selfStore.getRevision(draft.id)?.version).toBe(2);
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("consumed");
    expect(f.actionStore.listAudit(issued.capabilityId).filter((event) => event.event === "consumed")).toHaveLength(1);
  });

  it("C05: act without a real capability (empty/forged token) fails and leaves the draft untouched", () => {
    const f = openFixture("forged");
    const draft = draftOk(f);
    expectFail(f.service.act({
      capabilityToken: "cac1_" + "A".repeat(43),
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    }), "CAPABILITY_NOT_FOUND");
    expectFail(f.service.act({
      capabilityToken: "",
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    }), "CAPABILITY_INVALID");
    expectFail(f.service.act({
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    }), "CAPABILITY_INVALID");
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(capabilityRows(f)).toBe(0);
  });

  it("C06: wrong action binding is rejected without consuming the capability or changing the draft", () => {
    const f = openFixture("wrong-action");
    const draft = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    expectFail(f.service.act(actInput(issued, { action: "self_revision.reject" })), "CAPABILITY_ACTION_MISMATCH");
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("active");
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(actOk(f, issued).revision.status).toBe("active");
  });

  it("C07: wrong target id and wrong binding revision are rejected with zero state changes and no consume", () => {
    const f = openFixture("wrong-target");
    const first = draftOk(f);
    const second = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: first.id,
      targetRevision: first.version,
    });
    expectFail(f.service.act(actInput(issued, { targetId: second.id })), "CAPABILITY_TARGET_MISMATCH");
    expectFail(f.service.act(actInput(issued, { targetRevision: `${issued.target.revision}x` })), "CAPABILITY_TARGET_MISMATCH");
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("active");
    expect(f.selfStore.getActive()).toBeNull();
    expect(f.selfStore.getRevision(first.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getRevision(second.id)).toMatchObject({ status: "draft", version: 1 });
    expect(actOk(f, issued).revision.id).toBe(first.id);
    expect(f.selfStore.getRevision(second.id)?.status).toBe("draft");
  });

  it("C08: an expired capability is refused without consuming or applying it", () => {
    const f = openFixture("expired");
    const draft = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
      ttlSeconds: 1,
    });
    f.clock.advanceSeconds(1);
    expectFail(f.service.act(actInput(issued)), "CAPABILITY_EXPIRED");
    expect(f.actionStore.get(issued.capabilityId)).toMatchObject({ status: "expired", consumedAt: null });
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(rowCount(f.db, "sf_companion_action_capabilities")).toBe(1);
    expect(f.actionStore.list({ status: "consumed" })).toEqual([]);
  });

  it("C09: a capability issued by another owner cannot be consumed against this owner's revision (zero changes)", () => {
    const f = openFixture("other-owner");
    const draft = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    const foreignActionStore = new CompanionActionCapabilityStore(f.db, { ownerId: "other-owner", now: f.clock.now });
    const foreign = okData(foreignActionStore.issue({
      actor: { kind: "owner", ownerId: "other-owner" },
      action: "self_revision.activate",
      target: { kind: "self_revision", id: draft.id, revision: issued.target.revision },
    }));
    expectFail(f.service.act({
      capabilityToken: foreign.token,
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: issued.target.revision,
    }), "CAPABILITY_FORBIDDEN");
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(foreignActionStore.get(foreign.capabilityId)?.status).toBe("active");
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("active");
  });

  it("C10: binding includes head + active state, so an unconsumed capability for an older state cannot activate after state changes", () => {
    const f = openFixture("state-binding");
    const first = activateDraft(f, makeContent({ expression: "第一版表达。" }));
    expect(first.active.status).toBe("active");
    const draftB = draftOk(f, makeContent({ expression: "第二版表达。" }));
    const capB = issueOk(f, {
      action: "self_revision.activate",
      targetId: draftB.id,
      targetRevision: draftB.version,
    });
    // New revision C becomes active after capB was minted (head and active both change).
    const activeC = activateDraft(f, makeContent({ expression: "第三版表达。" })).active;
    expect(activeC.status).toBe("active");
    expect(activeC.id).not.toBe(draftB.id);
    expectFail(f.service.act(actInput(capB)), "SELF_CONFLICT");
    expect(f.actionStore.get(capB.capabilityId)?.status).toBe("consumed");
    expect(f.selfStore.getRevision(draftB.id)?.status).toBe("draft");
    expect(f.selfStore.getActive()?.id).toBe(activeC.id);
    expect(f.selfStore.getActive()?.expression).toBe("第三版表达。");
  });

  it("C11: concurrent act calls on one capability allow exactly one activation", async () => {
    const f = openFixture("concurrent");
    const draft = draftOk(f);
    const issued = issueOk(f, {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    const request = actInput(issued);
    const results = await Promise.all([
      Promise.resolve().then(() => f.service.act(request)),
      Promise.resolve().then(() => f.service.act(request)),
      Promise.resolve().then(() => f.service.act(request)),
    ]);
    const okCount = results.filter((result) => result.ok).length;
    expect(okCount).toBe(1);
    for (const result of results) {
      if (!result.ok) expect(result.code).toBe("CAPABILITY_ALREADY_USED");
    }
    expect(revisionCount(f)).toBe(1);
    expect(f.selfStore.list({ status: "active" })).toHaveLength(1);
    expect(f.selfStore.getRevision(draft.id)?.status).toBe("active");
    const consumedAudit = f.actionStore.listAudit(issued.capabilityId).filter((event) => event.event === "consumed");
    expect(consumedAudit).toHaveLength(1);
  });
});

// ── Companion proposals + rollback ───────────────────────────────────────────────────────────
describe("CompanionSelfService — pending Companion proposals and rollback", () => {
  it("P01: owner approves a pending Companion proposal through propose_approve capability", () => {
    const f = openFixture("proposal-approve");
    const proposal = proposeOk(f);
    expect(proposal.authorKind).toBe("companion_model");
    expect(proposal.proposedBy).toBe(f.selfStore.getIdentity().id);
    expect(f.service.snapshot().pendingProposals.map((row) => row.id)).toEqual([proposal.id]);
    const issued = issueOk(f, {
      action: "self_revision.propose_approve",
      targetId: proposal.id,
      targetRevision: proposal.version,
    });
    const acted = actOk(f, issued, { note: "同意这份提议" });
    expect(acted.revision).toMatchObject({
      id: proposal.id,
      status: "active",
      authorKind: "companion_model",
      proposedBy: f.selfStore.getIdentity().id,
      approvedBy: OWNER,
      reviewedBy: OWNER,
      decisionNote: "同意这份提议",
    });
    expect(f.service.snapshot().pendingProposals).toEqual([]);
    expect(f.service.snapshot().activeRevisionId).toBe(proposal.id);
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("consumed");
  });

  it("P02: owner rejects a pending Companion proposal through reject capability; replay cannot review it again", () => {
    const f = openFixture("proposal-reject");
    const proposal = proposeOk(f);
    const issued = issueOk(f, {
      action: "self_revision.reject",
      targetId: proposal.id,
      targetRevision: proposal.version,
    });
    const acted = actOk(f, issued, { note: "暂不符合" });
    expect(acted.revision).toMatchObject({
      id: proposal.id,
      status: "rejected",
      approvedBy: null,
      reviewedBy: OWNER,
      decisionNote: "暂不符合",
    });
    expect(f.selfStore.getActive()).toBeNull();
    expect(f.service.snapshot().pendingProposals).toEqual([]);
    expectFail(f.service.act(actInput(issued)), "CAPABILITY_ALREADY_USED");
    expect(f.selfStore.getRevision(proposal.id)?.status).toBe("rejected");
    expect(revisionCount(f)).toBe(1);
  });

  it("R01: rollback requires a fresh capability and creates a new active revision while old history rows stay unchanged", () => {
    const f = openFixture("rollback");
    const firstContent = makeContent({ expression: "第一版：简洁直接。" });
    const first = activateDraft(f, firstContent);
    const secondContent = makeContent({ expression: "第二版：温和展开。" });
    const second = activateDraft(f, secondContent);
    expect(second.active.id).not.toBe(first.active.id);
    const firstBefore = f.selfStore.getRevision(first.draft.id);
    const secondBefore = f.selfStore.getRevision(second.draft.id);
    expect(firstBefore?.status).toBe("retired");
    expect(secondBefore?.status).toBe("active");
    const head = f.selfStore.getHeadRevision();
    expect(head).toBe(2);
    // No capability → no rollback possible (there is no direct service method or bypass route).
    expectFail(f.service.issueCapability({
      action: "self_revision.rollback",
      targetId: first.draft.id,
      targetRevision: head - 1,
    }), "SELF_CONFLICT");
    expect(f.selfStore.getActive()?.id).toBe(second.draft.id);

    const issued = issueOk(f, {
      action: "self_revision.rollback",
      targetId: first.draft.id,
      targetRevision: head,
    });
    const acted = actOk(f, issued, { note: "回到第一版" });
    expect(acted.revision).toMatchObject({
      status: "active",
      rollbackOfRevisionId: first.draft.id,
      parentRevisionId: second.draft.id,
      revision: 3,
      approvedBy: OWNER,
      reviewedBy: OWNER,
      decisionNote: "回到第一版",
    });
    expect(acted.revision.expression).toBe(firstContent.expression);
    expect(acted.revision.personality).toBe(firstContent.personality);
    // The retired rollback target is never mutated; the immediately previous active row is
    // retired by the normal transition, keeping its content intact.
    expect(f.selfStore.getRevision(first.draft.id)).toEqual(firstBefore);
    const secondAfter = f.selfStore.getRevision(second.draft.id);
    expect(secondAfter).toMatchObject({
      ...secondBefore,
      status: "retired",
      retiredAt: secondBefore!.updatedAt,
      version: secondBefore!.version + 1,
    });
    const snap = f.service.snapshot();
    expect(snap.activeRevisionId).toBe(acted.revision.id);
    expect(snap.revisions.map((row) => row.revision)).toEqual([3, 2, 1]);
    expect(snap.revisions.find((row) => row.id === first.draft.id)).toEqual(firstBefore);
    expect(snap.revisions.find((row) => row.id === second.draft.id)).toEqual(secondAfter);
  });

  it("R02: rollback issuance rejects non-retired targets and stale head; forged/direct rollback changes nothing", () => {
    const f = openFixture("rollback-negative");
    const first = activateDraft(f, makeContent({ expression: "第一版。" }));
    const draft = draftOk(f, makeContent({ expression: "尚未生效。" }));
    const capBefore = capabilityRows(f);
    const head = f.selfStore.getHeadRevision();
    expect(head).toBe(2);
    expectFail(f.service.issueCapability({
      action: "self_revision.rollback", targetId: first.draft.id, targetRevision: head,
    }), "SELF_CONFLICT"); // active, not retired
    expectFail(f.service.issueCapability({
      action: "self_revision.rollback", targetId: draft.id, targetRevision: head,
    }), "SELF_CONFLICT"); // draft, not retired
    expectFail(f.service.act({
      capabilityToken: "cac1_" + "B".repeat(43),
      action: "self_revision.rollback",
      targetId: first.draft.id,
      targetRevision: head,
    }), "CAPABILITY_NOT_FOUND");
    expect(f.selfStore.getActive()?.id).toBe(first.draft.id);
    expect(revisionCount(f)).toBe(2);
    expect(capabilityRows(f)).toBe(capBefore);
    expect(f.actionStore.list({ status: "active" })).toEqual([]);
  });
});

// ── Routes with fake owner auth context ──────────────────────────────────────────────────────
describe("Companion self routes — owner gateway, flows and safe errors", () => {
  it("T01: owner route flow GET snapshot → create draft → issue → act → active snapshot", async () => {
    const f = openFixture("route-flow");
    const get1 = await dispatchRoute(f, "GET", "/companion/self");
    expect(get1.handled).toBe(true);
    expect(get1.response).toMatchObject({ status: 200, ok: true, error: null });
    expect((get1.response!.data as any).activeRevisionId).toBeNull();

    const created = await dispatchRoute(f, "POST", "/companion/self/drafts", {
      content: makeContent({ expression: "通过主人界面保存。" }),
      expectedHeadRevision: 0,
    });
    expect(created.response).toMatchObject({ status: 201, ok: true, error: null });
    const draft = (created.response!.data as CompanionSelfRevision);

    const issued = await dispatchRoute(f, "POST", "/companion/self/capabilities/issue", {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    expect(issued.response).toMatchObject({ status: 200, ok: true, error: null });
    const capability = issued.response!.data as IssuedCompanionSelfCapability;
    expect(capability.token).toMatch(/^cac1_/);
    expect(JSON.stringify(created.response)).not.toContain(capability.token);

    const acted = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", {
      capabilityToken: capability.token,
      action: capability.action,
      targetId: capability.target.id,
      targetRevision: capability.target.revision,
    });
    expect(acted.response).toMatchObject({ status: 200, ok: true, error: null });
    expect((acted.response!.data as CompanionSelfActResult).revision.status).toBe("active");
    expect(JSON.stringify(acted.response)).not.toContain(capability.token);

    const get2 = await dispatchRoute(f, "GET", "/companion/self");
    expect((get2.response!.data as any).activeRevisionId).toBe(draft.id);
    expect(JSON.stringify(get2.response)).not.toContain(capability.token);
    expect(JSON.stringify(get2.response)).not.toContain(sha256Hex(capability.token));
    expect(JSON.stringify(get2.response)).not.toContain("token_hash");
  });

  it("T02: a non-owner caller is rejected even when its body claims actor/ownerId=owner; zero rows written", async () => {
    const f = openFixture("route-foreign");
    const read = await dispatchRoute(f, "GET", "/companion/self", {}, { isOwner: false });
    expect(read.response).toMatchObject({ status: 403, ok: false, error: { code: "OWNER_REQUIRED" } });
    const write = await dispatchRoute(f, "POST", "/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 0,
      actor: { kind: "owner", id: OWNER },
      ownerId: OWNER,
    }, { isOwner: false });
    expect(write.response).toMatchObject({ status: 403, ok: false, error: { code: "OWNER_REQUIRED" } });
    const issue = await dispatchRoute(f, "POST", "/companion/self/capabilities/issue", {
      action: "self_revision.activate",
      targetId: "self_any",
      targetRevision: 1,
      actor: { kind: "owner", id: OWNER },
    }, { isOwner: false });
    expect(issue.response).toMatchObject({ status: 403, ok: false, error: { code: "OWNER_REQUIRED" } });
    expect(revisionCount(f)).toBe(0);
    expect(capabilityRows(f)).toBe(0);
  });

  it("T03: missing self runtime answers 404 COMPANION_SELF_DISABLED for owner and never 503/200", async () => {
    const f = openFixture("route-disabled");
    for (const [method, path] of [["GET", "/companion/self"], ["POST", "/companion/self/drafts"], ["POST", "/companion/self/capabilities/issue"]] as const) {
      const out = await dispatchRoute(f, method, path, {}, { includeService: false });
      expect(out.handled).toBe(true);
      expect(out.response).toMatchObject({ status: 404, ok: false, error: { code: "COMPANION_SELF_DISABLED" } });
    }
    expect(revisionCount(f)).toBe(0);
    expect(capabilityRows(f)).toBe(0);
  });

  it("T04: there is no ordinary direct activate/rollback endpoint; drafts endpoint rejects activate:true and unknown fields", async () => {
    const f = openFixture("route-bypass");
    const draft = draftOk(f);
    for (const path of ["/companion/self/activate", "/companion/self/rollback", "/companion/self/revisions"]) {
      const direct = await dispatchRoute(f, "POST", path, {
        revisionId: draft.id,
        expectedVersion: draft.version,
        expectedActiveRevisionId: null,
      });
      expect(direct.handled).toBe(false);
      expect(direct.response).toBeNull();
    }
    const sneaky = await dispatchRoute(f, "POST", "/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 1,
      activate: true,
    });
    expect(sneaky.response).toMatchObject({ status: 400, ok: false, error: { code: "SELF_INVALID" } });
    const sneakyActor = await dispatchRoute(f, "POST", "/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 1,
      actor: { kind: "owner", id: "other-owner" },
    });
    expect(sneakyActor.response).toMatchObject({ status: 400, ok: false, error: { code: "SELF_INVALID" } });
    const actNoCap = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    expect(actNoCap.response).toMatchObject({ status: 400, ok: false, error: { code: "CAPABILITY_INVALID" } });
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(revisionCount(f)).toBe(1);
    expect(capabilityRows(f)).toBe(0);
  });

  it("T05: route error mapping covers 410 expired, 403 wrong action/target, 404 missing target, 409 stale and 400 invalid; no token or raw text leaks", async () => {
    const f = openFixture("route-errors");
    const draft = draftOk(f);
    const expired = issueOk(f, {
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version, ttlSeconds: 1,
    });
    f.clock.advanceSeconds(1);
    const expiredOut = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", actInput(expired));
    expect(expiredOut.response).toMatchObject({ status: 410, ok: false, error: { code: "CAPABILITY_EXPIRED" } });
    expect(JSON.stringify(expiredOut.response)).not.toContain(expired.token);
    expect(expiredOut.response!.error!.message).toBe(companionSelfErrorMessage("CAPABILITY_EXPIRED"));

    const issued = issueOk(f, { action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version });
    const wrongAction = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", actInput(issued, { action: "self_revision.reject" }));
    expect(wrongAction.response).toMatchObject({ status: 403, ok: false, error: { code: "CAPABILITY_ACTION_MISMATCH" } });
    const wrongTarget = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", actInput(issued, { targetId: "self_missing" }));
    expect(wrongTarget.response).toMatchObject({ status: 403, ok: false, error: { code: "CAPABILITY_TARGET_MISMATCH" } });
    const wrongRevision = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", actInput(issued, { targetRevision: "sr1.wrong" }));
    expect(wrongRevision.response).toMatchObject({ status: 403, ok: false, error: { code: "CAPABILITY_TARGET_MISMATCH" } });
    for (const out of [wrongAction, wrongTarget, wrongRevision]) {
      expect(JSON.stringify(out.response)).not.toContain(issued.token);
      expect(out.response!.error!.message).not.toContain("SQLITE");
    }

    const stale = await dispatchRoute(f, "POST", "/companion/self/capabilities/issue", {
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version + 7,
    });
    expect(stale.response).toMatchObject({ status: 409, ok: false, error: { code: "SELF_CONFLICT" } });
    const missing = await dispatchRoute(f, "POST", "/companion/self/capabilities/issue", {
      action: "self_revision.activate", targetId: "self_missing", targetRevision: 1,
    });
    expect(missing.response).toMatchObject({ status: 404, ok: false, error: { code: "SELF_NOT_FOUND" } });
    const extra = await dispatchRoute(f, "POST", "/companion/self/capabilities/issue", {
      action: "self_revision.activate", targetId: draft.id, targetRevision: draft.version, ownerId: OWNER,
    });
    expect(extra.response).toMatchObject({ status: 400, ok: false, error: { code: "CAPABILITY_INVALID" } });
    expect(f.selfStore.getRevision(draft.id)).toMatchObject({ status: "draft", version: 1 });
    expect(f.selfStore.getActive()).toBeNull();
    expect(f.actionStore.get(issued.capabilityId)?.status).toBe("active");

    const good = await dispatchRoute(f, "POST", "/companion/self/capabilities/act", actInput(issued));
    expect(good.response).toMatchObject({ status: 200, ok: true, error: null });
    expect((good.response!.data as CompanionSelfActResult).revision.status).toBe("active");
  });
});

// ── Full panel handler: peer auth + cache headers ───────────────────────────────────────────
describe("Companion self routes behind the real panel handler", () => {
  it("T06: verified owner peer (whose id is not 'owner') operates the flow; responses are Cache-Control:no-store and never leak token/hash", async () => {
    const f = openFixture("panel-owner");
    const handler = panelFor(f.service, false);
    const read = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion/self");
    expect(read.status).toBe(200);
    expect(read.body.ok).toBe(true);
    expect(read.body.data.identity.ownerId).toBe(OWNER);
    expect(read.headers["cache-control"]).toContain("no-store");
    expect(read.headers["x-content-type-options"]).toBe("nosniff");

    const created = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 0,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.proposedBy).toBe(OWNER);
    expect(created.headers["cache-control"]).toContain("no-store");
    const draft = created.body.data as CompanionSelfRevision;

    const issued = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/self/capabilities/issue", {
      action: "self_revision.activate",
      targetId: draft.id,
      targetRevision: draft.version,
    });
    expect(issued.status).toBe(200);
    expect(issued.headers["cache-control"]).toContain("no-store");
    const cap = issued.body.data as IssuedCompanionSelfCapability;
    expect(cap.token).toMatch(/^cac1_/);
    const hash = sha256Hex(cap.token);

    const acted = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/self/capabilities/act", {
      capabilityToken: cap.token,
      action: cap.action,
      targetId: cap.target.id,
      targetRevision: cap.target.revision,
    });
    expect(acted.status).toBe(200);
    expect(acted.headers["cache-control"]).toContain("no-store");
    expect(acted.text).not.toContain(cap.token);
    expect(acted.text).not.toContain(hash);

    const after = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion/self");
    expect(after.status).toBe(200);
    expect(after.body.data.activeRevisionId).toBe(draft.id);
    expect(after.text).not.toContain(cap.token);
    expect(after.text).not.toContain(hash);
    expect(after.text).not.toContain("token_hash");
    expect(after.headers["cache-control"]).toContain("no-store");
  });

  it("T07: pet principal and a bare pairing-style Authorization bearer are denied before any self write (403, zero rows)", async () => {
    const f = openFixture("panel-pet");
    const handler = panelFor(f.service, false);
    const petGet = await invokePanel(handler, PET_PEER, "GET", "/superfish/api/companion/self");
    expect(petGet.status).toBe(403);
    expect(petGet.body.error.code).toBe("OWNER_REQUIRED");
    const petPost = await invokePanel(handler, PET_PEER, "POST", "/superfish/api/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 0,
      actor: { kind: "owner", id: OWNER },
      ownerId: OWNER,
    });
    expect(petPost.status).toBe(403);
    expect(petPost.body.error.code).toBe("OWNER_REQUIRED");

    const bearerGet = await invokePanel(handler, undefined, "GET", "/superfish/api/companion/self", undefined, {
      authorization: "Bearer sf_pairing_or_pet_long_lived_token",
    });
    expect(bearerGet.status).toBe(403);
    expect(bearerGet.body.error.code).toBe("OWNER_REQUIRED");
    const bearerPost = await invokePanel(handler, undefined, "POST", "/superfish/api/companion/self/drafts", {
      content: makeContent(),
      expectedHeadRevision: 0,
    }, { authorization: "Bearer sf_pairing_or_pet_long_lived_token" });
    expect(bearerPost.status).toBe(403);
    expect(bearerPost.body.error.code).toBe("OWNER_REQUIRED");

    expect(revisionCount(f)).toBe(0);
    expect(capabilityRows(f)).toBe(0);
    expect(f.selfStore.getActive()).toBeNull();
  });
});

// ── Host wiring: default-off runtime + enabled runtime ──────────────────────────────────────
function hostContextStub() {
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info(): void {}, warn(): void {}, error(): void {} },
    llm: { async *stream(): AsyncIterable<unknown> { /* never called in these tests */ } },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return ctx;
}

function validHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 8192,
      outputReserveTokens: 1024,
      safetyMarginTokens: 256,
      toolSchemaReserveTokens: 0,
      windowSource: "host-self-test-owner-window",
    },
  };
}

describe("Host wiring — Companion self routes only exist with enabled Companion V2 runtime", () => {
  it("H01: default config (no file) creates no self service; owner GET returns 404 COMPANION_SELF_DISABLED and zero identity rows", async () => {
    const dir = tempDir("host-off");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContextStub() as never, {
        dataDir: dir,
        aiWorkerEnabled: false,
        corpusBackfillOnBoot: false,
        stationRelayOnBoot: false,
      });
      expect(handle.companionSelf).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", "/superfish/api/companion/self");
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ ok: false, error: { code: "COMPANION_SELF_DISABLED" } });
      const write = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/self/drafts", {
        content: makeContent(),
        expectedHeadRevision: 0,
      });
      expect(write.status).toBe(404);
      expect(write.body.error.code).toBe("COMPANION_SELF_DISABLED");
      await handle.disposeAsync();
      handle = undefined;
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_identity").get() as { n: number }).n)).toBe(0);
        expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_revisions").get() as { n: number }).n)).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("H02: explicit enabled local config wires CompanionSelfService and owner snapshot/draft routes", async () => {
    const dir = tempDir("host-on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(validHostConfig()), "utf8");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostContextStub() as never, {
        dataDir: dir,
        aiWorkerEnabled: false,
        corpusBackfillOnBoot: false,
        stationRelayOnBoot: false,
      });
      expect(handle.companionSelf).toBeDefined();
      const read = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", "/superfish/api/companion/self");
      expect(read.status).toBe(200);
      expect(read.body.data.constitution.clauses).toHaveLength(7);
      expect(read.body.data.identity.ownerId).toBe(OWNER);
      const created = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/self/drafts", {
        content: makeContent(),
        expectedHeadRevision: 0,
      });
      expect(created.status).toBe(201);
      expect(created.body.data.status).toBe("draft");
      expect(handle.companionSelf!.snapshot().pendingDrafts).toHaveLength(1);
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });
});
