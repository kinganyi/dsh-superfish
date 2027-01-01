import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { handleSidebarRailRoutes } from "../src/host/routes/sidebar-rail-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function freshControlDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  return db;
}

async function callRail(method: string, path: string, owner = true, body?: unknown) {
  const replies: Array<{ status: number; ok: boolean; data: any; error: any }> = [];
  let gateCalls = 0;
  const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
  const sp = new URLSearchParams(path.includes("?") ? path.split("?")[1] : "");
  const cleanSeg = seg[0]?.includes("?") ? [seg[0].split("?")[0], ...seg.slice(1)] : seg;
  const rctx = {
    method, subpath: "/" + cleanSeg.join("/"), seg: cleanSeg, sp, isOwner: owner,
    requireOwner: () => { gateCalls += 1; return owner; },
    readJsonBodyOrReply: async () => ({ body: body ?? {}, rawText: JSON.stringify(body ?? {}) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => replies.push({ status, ok, data, error }),
  } as unknown as RouteContext;
  const matched = await handleSidebarRailRoutes(rctx);
  return { matched, replies, gateCalls };
}

describe("R3 integration: formal migration 0080 and mounted sidebar rail backend", () => {
  it("formal 0080 migration applies cleanly to v80, creates rail tables and indexes, and is idempotent", () => {
    const db = freshControlDb();
    const first = ensureMigrations(db, "control");
    expect(first).toEqual({ version: 83, applied: 83 });
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(83);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=80").get()?.name).toBe("0080_v95_sidebar_session_notes.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=81").get()?.name).toBe("0081_v96_w24_path_roots.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=82").get()?.name).toBe("0082_v97_prompt_catalog.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version=83").get()?.name).toBe("0083_v98_agent_links.sql");
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'sf_agent_link_%' ORDER BY name")
      .all().map((r) => String(r.name))).toEqual([
      "sf_agent_link_bindings", "sf_agent_link_requests", "sf_agent_link_targets", "sf_agent_link_turns",
    ]);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_sf_agent_link_targets_one_active'")
      .get()?.name).toBe("idx_sf_agent_link_targets_one_active");
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'sf_rail_%' ORDER BY name").all().map((r) => String(r.name));
    expect(tables).toEqual(["sf_rail_delivery_receipts", "sf_rail_session_notes"]);
    const indexes = db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name LIKE 'idx_sf_rail_%' ORDER BY name").all().map((r) => String(r.name));
    expect(indexes).toEqual(["idx_sf_rail_delivery_target", "idx_sf_rail_notes_catalog", "idx_sf_rail_notes_project", "idx_sf_rail_notes_session"]);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: 83 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  });

  it("formal 0080 DDL matches handoff SQL DDL body byte-for-byte", () => {
    const formal = readFileSync(new URL("../src/storage/migrations/control/0080_v95_sidebar_session_notes.sql", import.meta.url), "utf8");
    const handoff = readFileSync(new URL("../migration-handoff/sidebar-rail/session-notes.sql", import.meta.url), "utf8");
    const stripHeader = (s: string) => s.split(/\r?\n/).filter(l => !l.startsWith("--")).join("\n").trim();
    expect(stripHeader(formal)).toBe(stripHeader(handoff));
  });

  it("panel-routes DOMAIN_ROUTES mounts handleSidebarRailRoutes before handleN1ProjectRoutes", () => {
    const pr = readFileSync(fileURLToPath(new URL("../src/host/panel-routes.ts", import.meta.url)), "utf8");
    expect(pr).toContain('import { handleSidebarRailRoutes } from "./routes/sidebar-rail-routes.ts";');
    const a = pr.indexOf("  handleN1ArtifactLedgerRoutes,");
    const r = pr.indexOf("  handleSidebarRailRoutes,", a);
    const p = pr.indexOf("  handleN1ProjectRoutes,", a);
    expect(a).toBeGreaterThan(-1);
    expect(r).toBeGreaterThan(a);
    expect(p).toBeGreaterThan(r);
  });

  it("handleSidebarRailRoutes requires owner, matches /n1/rail paths and never swallows other N1 routes", async () => {
    const db = freshControlDb();
    ensureMigrations(db, "control");
    const nonOwner = await callRail("GET", "/n1/rail/context?sessionUid=none", false);
    expect(nonOwner.gateCalls).toBeGreaterThan(0);
    expect(nonOwner.matched || nonOwner.replies.length === 0 || nonOwner.replies.every(r => r.status !== 200)).toBe(true);
    for (const other of ["/n1/projects", "/n1/projects/p1", "/n1/knowledge/graph", "/n1/bots"]) {
      const res = await callRail("GET", other, true);
      expect(res.matched, other).toBe(false);
    }
  });

  it("src/client/index.tsx mounts applySidebarRail via sidebarRightTabs inject", () => {
    const ci = readFileSync(fileURLToPath(new URL("../src/client/index.tsx", import.meta.url)), "utf8");
    expect(ci).toContain('import { applySidebarRail } from "./sidebar-rail/index.tsx";');
    expect(ci).toContain('ctx.inject(["sidebarRightTabs"]');
    expect(ci).toContain("applySidebarRail(railCtx)");
  });
});
