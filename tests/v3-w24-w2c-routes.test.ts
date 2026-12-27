import { describe, expect, it } from "vitest";
import type { RouteContext } from "../src/host/route-helpers.ts";
import type { TruthProjectionService } from "../src/app/truth/truth-projection-service.ts";
import type { SfPathRegistry } from "../src/app/storage/sf-path-registry.ts";
import type { MaterialPatrolService } from "../src/app/library/material-patrol-service.ts";
import { tryHandleW24TruthRoutes } from "../src/host/routes/w24-truth-routes.ts";
import { tryHandleW24PathRoutes } from "../src/host/routes/w24-path-routes.ts";
import { tryHandleW24LibraryPatrolRoutes } from "../src/host/routes/w24-library-patrol-routes.ts";
import { SfPathError } from "../src/app/storage/sf-path-registry.ts";

type Sent = { status: number; ok: boolean; data: unknown; error: { code: string; message: string } | null };

function makeCtx(method: string, url: string, body: Record<string, unknown> | null = null, owner = true) {
  const sent: Sent[] = [];
  const parsed = new URL(url, "http://localhost");
  const prefix = "/superfish/api";
  let subpath = parsed.pathname.startsWith(prefix) ? parsed.pathname.slice(prefix.length) || "/" : parsed.pathname;
  const ctx = {
    req: { url },
    res: { destroyed: false },
    method,
    subpath,
    sp: parsed.searchParams,
    requireOwner: () => owner,
    sendJson: (status: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
      sent.push({ status, ok, data, error });
    },
    readJsonBodyOrReply: async () => (body === null ? null : { body, rawText: JSON.stringify(body) }),
  } as unknown as RouteContext;
  return { ctx, sent };
}

function truthStub(overrides: Partial<Record<keyof TruthProjectionService, unknown>> = {}) {
  const calls: unknown[][] = [];
  const service = {
    searchTruth: (q: string, o: unknown) => { calls.push(["searchTruth", q, o]); return [{ id: "t1", title: "命中" }]; },
    getTruthDetail: (id: string) => (id === "t1" ? { id: "t1", title: "详情" } : null),
    reconcile: (input: unknown, opts: unknown) => { calls.push(["reconcile", input, opts]); return { dryRun: (opts as { dryRun?: boolean })?.dryRun ?? true, added: [], updated: [], toMarkSuperseded: [], unchanged: [], counts: { added: 0, updated: 0, toMarkSuperseded: 0, unchanged: 0 } }; },
    markForgotten: (key: string) => { calls.push(["markForgotten", key]); return { changed: true, id: "t1", lifecycleState: "forgotten" }; },
    ...overrides,
  } as unknown as TruthProjectionService;
  return { service, calls };
}

describe("W24-W2C truth route module", () => {
  it("returns false for unrelated URLs and requires an owner before touching the service", async () => {
    const { service, calls } = truthStub();
    const { ctx } = makeCtx("GET", "/superfish/api/library");
    expect(await tryHandleW24TruthRoutes(ctx, { truth: service })).toBe(false);
    const guarded = makeCtx("GET", "/superfish/api/n1/w24/truth/search?q=x", null, false);
    expect(await tryHandleW24TruthRoutes(guarded.ctx, { truth: service })).toBe(true);
    expect(guarded.sent.length).toBe(0);
    expect(calls.length).toBe(0);
  });

  it("GET /search and GET /detail map query params to the service and return JSON", async () => {
    const { service, calls } = truthStub();
    const search = makeCtx("GET", "/superfish/api/n1/w24/truth/search?q=%E7%BB%9F%E4%B8%80&limit=5");
    expect(await tryHandleW24TruthRoutes(search.ctx, { truth: service })).toBe(true);
    expect(search.sent[0]?.status).toBe(200);
    expect((search.sent[0]?.data as { count: number }).count).toBe(1);
    expect(calls[0]?.[1]).toBe("统一");
    const detail = makeCtx("GET", "/superfish/api/n1/w24/truth/detail?id=t1");
    await tryHandleW24TruthRoutes(detail.ctx, { truth: service });
    expect(detail.sent[0]?.status).toBe(200);
    const missing = makeCtx("GET", "/superfish/api/n1/w24/truth/detail?id=none");
    await tryHandleW24TruthRoutes(missing.ctx, { truth: service });
    expect(missing.sent[0]?.status).toBe(404);
  });

  it("POST /reconcile defaults to dryRun=true and only executes when explicitly false; POST /forget marks forgotten", async () => {
    const { service, calls } = truthStub();
    const a = makeCtx("POST", "/superfish/api/n1/w24/truth/reconcile", { memories: [{ entry_id: "e1" }] });
    await tryHandleW24TruthRoutes(a.ctx, { truth: service });
    expect((calls.find((c) => c[0] === "reconcile")?.[2] as { dryRun: boolean }).dryRun).toBe(true);
    const b = makeCtx("POST", "/superfish/api/n1/w24/truth/reconcile", { memories: [], docs: [], dryRun: false });
    await tryHandleW24TruthRoutes(b.ctx, { truth: service });
    expect((calls.filter((c) => c[0] === "reconcile").at(-1)?.[2] as { dryRun: boolean }).dryRun).toBe(false);
    const f = makeCtx("POST", "/superfish/api/n1/w24/truth/forget", { id: "t1" });
    await tryHandleW24TruthRoutes(f.ctx, { truth: service });
    expect(calls.some((c) => c[0] === "markForgotten" && c[1] === "t1")).toBe(true);
    expect(f.sent[0]?.status).toBe(200);
  });
});

function pathStub() {
  return {
    listRootHealth: () => [{ alias: "data", kind: "data", absPath: "C:/x", createdAt: "", updatedAt: "", health: { status: "ok", drift: false, message: "ok" } }],
    inspectRootHealth: (alias: string) => ({ status: "ok", drift: false, message: alias }),
    toFsPath: (uri: string) => {
      if (uri.includes("..")) throw new SfPathError("SF_PATH_ESCAPE", "拒绝 .. 路径逃逸。");
      return "C:/x/ok.txt";
    },
  } as unknown as SfPathRegistry;
}

describe("W24-W2C path route module", () => {
  it("lists roots with health and dry-runs resolve without writing", async () => {
    const { ctx, sent } = makeCtx("GET", "/superfish/api/n1/w24/paths/roots");
    expect(await tryHandleW24PathRoutes(ctx, { registry: pathStub() })).toBe(true);
    expect((sent[0]?.data as { roots: unknown[] }).roots.length).toBe(1);
    const r = makeCtx("POST", "/superfish/api/n1/w24/paths/resolve", { uri: "sf://data/ok.txt" });
    await tryHandleW24PathRoutes(r.ctx, { registry: pathStub() });
    expect(r.sent[0]?.status).toBe(200);
    expect((r.sent[0]?.data as { absPath: string }).absPath).toBe("C:/x/ok.txt");
    const bad = makeCtx("POST", "/superfish/api/n1/w24/paths/resolve", { uri: "sf://data/../secret" });
    await tryHandleW24PathRoutes(bad.ctx, { registry: pathStub() });
    expect(bad.sent[0]?.status).toBe(400);
    expect(bad.sent[0]?.error?.code).toBe("SF_PATH_ESCAPE");
  });

  it("plans a migration dry-run and exposes no HTTP write migration route", async () => {
    const calls: unknown[] = [];
    const planning = (input: unknown) => { calls.push(input); return { planId: "w24c-0123456789abcdef", sourceRoot: "C:/src", targetRoot: "C:/dst", files: [], totalFiles: 0, totalBytes: 0, createdAt: "" }; };
    const p = makeCtx("POST", "/superfish/api/n1/w24/paths/plan", { sourceRoot: "C:/src", targetRoot: "C:/dst" });
    await tryHandleW24PathRoutes(p.ctx, { registry: pathStub(), planMigration: planning as never });
    expect(p.sent[0]?.status).toBe(200);
    expect((p.sent[0]?.data as { dryRun: boolean }).dryRun).toBe(true);
    const stage = makeCtx("POST", "/superfish/api/n1/w24/paths/stage", {});
    await tryHandleW24PathRoutes(stage.ctx, { registry: pathStub() });
    expect(stage.sent[0]?.status).toBe(404);
    const guarded = makeCtx("GET", "/superfish/api/n1/w24/paths/roots", null, false);
    await tryHandleW24PathRoutes(guarded.ctx, { registry: pathStub() });
    expect(guarded.sent.length).toBe(0);
  });
});

describe("W24-W2C library patrol route module", () => {
  it("GET/POST /preview return the packet and POST /ingest forwards candidates", async () => {
    const calls: unknown[] = [];
    const patrol = {
      buildPatrolPromptPacket: (id: string) => { calls.push(["preview", id]); return { projectId: id, existingDigest: "", existingCount: 0, pendingCount: 0, canPropose: true, instructions: "x", allowedKinds: [] }; },
      ingestPatrolCandidates: async (id: string, session: string, candidates: unknown[]) => { calls.push(["ingest", id, session, candidates]); return { proposedCount: 0, skippedCount: 0, items: [], skippedReasons: [], nextEligibleAt: null }; },
    } as unknown as MaterialPatrolService;
    const g = makeCtx("GET", "/superfish/api/n1/w24/library-patrol/preview?projectId=p1");
    expect(await tryHandleW24LibraryPatrolRoutes(g.ctx, { patrol })).toBe(true);
    expect(g.sent[0]?.status).toBe(200);
    const pr = makeCtx("POST", "/superfish/api/n1/w24/library-patrol/preview", { projectId: "p2" });
    await tryHandleW24LibraryPatrolRoutes(pr.ctx, { patrol });
    expect(calls.some((c) => c[0] === "preview" && c[1] === "p2")).toBe(true);
    const ing = makeCtx("POST", "/superfish/api/n1/w24/library-patrol/ingest", { projectId: "p1", sessionUid: "su", candidates: [{ title: "x" }] });
    await tryHandleW24LibraryPatrolRoutes(ing.ctx, { patrol });
    expect(ing.sent[0]?.status).toBe(200);
    expect(calls.some((c) => c[0] === "ingest" && c[2] === "su")).toBe(true);
  });

  it("enforces the owner guard and validates input", async () => {
    const patrol = {} as unknown as MaterialPatrolService;
    const guarded = makeCtx("GET", "/superfish/api/n1/w24/library-patrol/preview?projectId=p1", null, false);
    await tryHandleW24LibraryPatrolRoutes(guarded.ctx, { patrol });
    expect(guarded.sent.length).toBe(0);
    const bad = makeCtx("GET", "/superfish/api/n1/w24/library-patrol/preview");
    await tryHandleW24LibraryPatrolRoutes(bad.ctx, { patrol });
    expect(bad.sent[0]?.status).toBe(400);
  });
});
