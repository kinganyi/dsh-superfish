import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RouteContext } from "../src/host/route-helpers.ts";
import { handleN1ArtifactLedgerRoutes } from "../src/host/routes/n1-artifact-ledger-routes.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

interface Reply { status: number; ok: boolean; data: any; error: { code: string; message: string } | null }
interface CallResult { matched: boolean; replies: Reply[]; gateCalls: number }

async function callRoute(db: SqlDatabase | undefined, dataDir: string | undefined, method: string,
  path: string, body?: unknown, owner = true): Promise<CallResult> {
  const replies: Reply[] = [];
  let gateCalls = 0;
  const seg = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  const rctx = {
    method, subpath: `/${seg.join("/")}`, seg, sp: new URLSearchParams(), isOwner: owner,
    deps: { controlDb: db, dataDir },
    requireOwner: () => { gateCalls += 1; return owner; },
    readJsonBodyOrReply: async () => (body === undefined ? null : {
      body: body as Record<string, unknown>, rawText: JSON.stringify(body),
    }),
    sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
      replies.push({ status, ok, data, error });
    },
  } as unknown as RouteContext;
  const matched = await handleN1ArtifactLedgerRoutes(rctx);
  return { matched, replies, gateCalls };
}

function ledgerFixture() {
  const dir = mkdtempSync(join(tmpdir(), "sf-int-artifact-routes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, "project");
  mkdirSync(root);
  const file = join(root, "one.txt");
  writeFileSync(file, "abcdef");
  const db = openSqlite(":memory:");
  cleanups.push(() => db.close());
  expect(ensureMigrations(db, "control").version).toBe(83);
  db.prepare("INSERT INTO sf_projects(project_id,key,name,type,root_path,created_at,updated_at) VALUES ('p','k','n','code',?,'t','t')").run(root);
  db.exec("INSERT INTO sf_outcome_requests(outcome_id,project_id,name,spec,original_spec,created_at,updated_at) VALUES ('o','p','n','s','s','t','t')");
  const add = (id: string, uri: string, createdAt = "t") => db.prepare(`INSERT INTO sf_outcome_deliveries
    (delivery_id,outcome_id,group_id,version_label,kind,title,uri,source_kind,created_at)
    VALUES (?,'o','g','v','file','n',?,'present',?)`).run(id, uri, createdAt);
  add("d", file);
  const sha = createHash("sha256").update("abcdef").digest("hex");
  return { dir, root, file, db, add, sha };
}

describe("control 0079 artifact ledger migration is self-sufficient", () => {
  it("creates both tables, six review columns, immutable triggers and the adoption index without runtime DDL", () => {
    const db = openSqlite(":memory:");
    cleanups.push(() => db.close());
    const first = ensureMigrations(db, "control");
    expect(first.version).toBe(83);
    expect(first.applied).toBe(83);
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(83);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 82").get()?.name).toBe("0082_v97_prompt_catalog.sql");
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 83").get()?.name).toBe("0083_v98_agent_links.sql");

    const linkTables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name LIKE 'sf_agent_link_%' ORDER BY name`).all().map((row) => String(row.name));
    expect(linkTables).toEqual([
      "sf_agent_link_bindings", "sf_agent_link_requests", "sf_agent_link_targets", "sf_agent_link_turns",
    ]);
    const activeTargetIndex = db.prepare(`SELECT sql FROM sqlite_schema
      WHERE type='index' AND name='idx_sf_agent_link_targets_one_active'`).get()?.sql;
    expect(String(activeTargetIndex)).toContain("CREATE UNIQUE INDEX");
    expect(String(activeTargetIndex)).toContain("WHERE status = 'active'");

    const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('sf_artifact_snapshots','sf_artifact_annotations') ORDER BY name`).all().map((row) => String(row.name));
    expect(tables).toEqual(["sf_artifact_annotations", "sf_artifact_snapshots"]);
    const columns = db.prepare("PRAGMA table_info(sf_artifact_annotations)").all().map((row) => String(row.name));
    for (const column of ["verdict", "verdict_note", "reviewed_by", "reviewed_at", "attribution_json", "adopted_in_delivery_id"]) {
      expect(columns).toContain(column);
    }
    const triggers = db.prepare(`SELECT name FROM sqlite_schema WHERE type='trigger'
      AND name LIKE 'trg_sf_snapshot_%' ORDER BY name`).all().map((row) => String(row.name));
    expect(triggers).toEqual(["trg_sf_snapshot_immutable", "trg_sf_snapshot_no_delete", "trg_sf_snapshot_no_replace"]);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_sf_artifact_adoptions'").get()?.name)
      .toBe("idx_sf_artifact_adoptions");
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_sf_artifact_digest'").get()?.name)
      .toBe("idx_sf_artifact_digest");
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_sf_artifact_notes'").get()?.name)
      .toBe("idx_sf_artifact_notes");

    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: 83 });
    expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(83);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("N1 artifact ledger routes through RouteContext", () => {
  it("captures a snapshot, reports current then changed drift, and maps a missing source to 404", async () => {
    const f = ledgerFixture();
    const missing = await callRoute(f.db, f.dir, "GET", "/n1/artifacts/snapshots/d");
    expect(missing.matched).toBe(true);
    expect(missing.replies[0]).toMatchObject({ status: 404, ok: false, error: { code: "SNAPSHOT_NOT_FOUND" } });

    const bad = await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "" });
    expect(bad.replies[0].status).toBe(400);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_snapshots").get()?.n).toBe(0);

    const captured = await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "d" });
    expect(captured.replies[0]).toMatchObject({ status: 200, ok: true });
    expect(captured.replies[0].data.snapshot).toMatchObject({
      deliveryId: "d", snapshotSha256: f.sha, originalSha256: f.sha, sizeBytes: 6,
    });
    expect(captured.replies[0].data.snapshot.summary).toBeTruthy();

    const got = await callRoute(f.db, f.dir, "GET", "/n1/artifacts/snapshots/d");
    expect(got.replies[0].data).toMatchObject({ drift: "current", annotations: [] });
    expect(got.replies[0].data.snapshot.snapshotSha256).toBe(f.sha);

    writeFileSync(f.file, "changed");
    const changed = await callRoute(f.db, f.dir, "GET", "/n1/artifacts/snapshots/d");
    expect(changed.replies[0].data.drift).toBe("changed");
    const nope = await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "missing" });
    expect(nope.replies[0]).toMatchObject({ status: 404, error: { code: "SNAPSHOT_SOURCE_UNAVAILABLE" } });
    f.add("gone", join(f.root, "gone.txt"), "t2");
    const gone = await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "gone" });
    expect(gone.replies[0]).toMatchObject({ status: 404, error: { code: "SNAPSHOT_SOURCE_UNAVAILABLE" } });
  });

  it("never misreports non-ENOENT drift read failures as missing (returns service error; true ENOENT still missing)", async () => {
    const f = ledgerFixture();
    const captured = await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "d" });
    expect(captured.replies[0].status).toBe(200);

    // Non-ENOENT failure: replace the original file with a directory at the same path (EISDIR/EPERM on read).
    rmSync(f.file);
    mkdirSync(f.file);
    const unreadable = await callRoute(f.db, f.dir, "GET", "/n1/artifacts/snapshots/d");
    expect(unreadable.replies[0].status).toBe(500);
    expect(unreadable.replies[0].ok).toBe(false);
    expect(unreadable.replies[0].data).toBeNull();

    // True absence (ENOENT) still maps to honest drift="missing" with 200.
    rmSync(f.file, { recursive: true, force: true });
    const absent = await callRoute(f.db, f.dir, "GET", "/n1/artifacts/snapshots/d");
    expect(absent.replies[0]).toMatchObject({ status: 200, ok: true });
    expect(absent.replies[0].data.drift).toBe("missing");
  });

  it("validates annotation input as 400, audits confirmed review attribution, and serves only confirmed/adopted context", async () => {
    const f = ledgerFixture();
    await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "d" });
    const anchor = { kind: "range", start: 1, end: 4 };

    const outOfBound = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor: { kind: "range", start: 0, end: 9999 }, body: "越界",
    });
    expect(outOfBound.replies[0]).toMatchObject({ status: 400, error: { code: "INVALID_ANNOTATION_INPUT" } });
    const tooLong = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor, body: "x".repeat(4001),
    });
    expect(tooLong.replies[0].status).toBe(400);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_annotations").get()?.n).toBe(0);

    const added = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor, body: "换色", actor: "not-owner",
    });
    expect(added.replies[0].status).toBe(201);
    const id = added.replies[0].data.annotationId;
    expect(typeof id).toBe("string");
    expect(added.replies[0].data.item).toMatchObject({
      annotationId: id, deliveryId: "d", body: "换色", actor: "owner", verdict: "pending", attribution: null,
    });
    const listed = await callRoute(f.db, f.dir, "GET", "/n1/deliveries/d/annotations");
    expect(listed.replies[0].data.items).toHaveLength(1);

    const reviewed = await callRoute(f.db, f.dir, "POST", `/n1/artifacts/annotations/${id}/review`, {
      verdict: "confirmed", note: "采用",
    });
    expect(reviewed.replies[0].status).toBe(200);
    expect(reviewed.replies[0].data).toMatchObject({
      annotationId: id, verdict: "confirmed", verdictNote: "采用", reviewedBy: "owner",
    });
    expect(reviewed.replies[0].data.attribution).toMatchObject({
      actorKind: "human", actorId: "owner", onBehalfOf: "owner", delegationRef: "panel:n1-artifact-review",
    });
    expect(reviewed.replies[0].data.attribution.recordedBy).toBeTruthy();
    const audit = f.db.prepare(`SELECT decision, actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref
      FROM sf_audit WHERE action='artifact.annotation.review' AND target_id=?`).all(id);
    expect(audit).toMatchObject([{ decision: "allow", actor_kind: "human", actor_id: "owner" }]);

    f.add("next", f.file, "t2");
    const second = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor, body: "第二条",
    });
    const id2 = second.replies[0].data.annotationId;
    const noTarget = await callRoute(f.db, f.dir, "POST", `/n1/artifacts/annotations/${id2}/review`, { verdict: "adopted" });
    expect(noTarget.replies[0]).toMatchObject({ status: 400, error: { code: "INVALID_ANNOTATION_INPUT" } });
    const adopted = await callRoute(f.db, f.dir, "POST", `/n1/artifacts/annotations/${id2}/review`, {
      verdict: "adopted", adoptedInDeliveryId: "next",
    });
    expect(adopted.replies[0].status).toBe(200);
    expect(adopted.replies[0].data).toMatchObject({ verdict: "adopted", adoptedInDeliveryId: "next" });

    const third = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor, body: "驳回",
    });
    await callRoute(f.db, f.dir, "POST", `/n1/artifacts/annotations/${third.replies[0].data.annotationId}/review`, {
      verdict: "rejected",
    });
    const context = await callRoute(f.db, f.dir, "GET", "/n1/deliveries/d/adoption-context");
    expect(context.replies[0].data.items).toEqual([
      { anchor, body: "换色", verdict: "confirmed" },
      { anchor, body: "第二条", verdict: "adopted" },
    ]);
    expect(Object.keys(context.replies[0].data.items[0]).sort()).toEqual(["anchor", "body", "verdict"]);
  });

  it("the three write routes write nothing when requireOwner returns false", async () => {
    const f = ledgerFixture();
    await callRoute(f.db, f.dir, "POST", "/n1/artifacts/snapshots", { deliveryId: "d" });
    const added = await callRoute(f.db, f.dir, "POST", "/n1/deliveries/d/annotations", {
      snapshotSha256: f.sha, anchor: { kind: "point", x: 0.1, y: 0.1 }, body: "待审",
    });
    const id = added.replies[0].data.annotationId;
    f.add("d2", f.file, "t2");
    const counts = () => ({
      snapshots: f.db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_snapshots").get()?.n,
      annotations: f.db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_annotations").get()?.n,
      audits: f.db.prepare("SELECT COUNT(*) AS n FROM sf_audit").get()?.n,
    });
    const before = counts();
    const calls: [string, string, unknown][] = [
      ["POST", "/n1/artifacts/snapshots", { deliveryId: "d2" }],
      ["POST", "/n1/deliveries/d/annotations", { snapshotSha256: f.sha, anchor: { kind: "point", x: 0.1, y: 0.1 }, body: "不该写入" }],
      ["POST", `/n1/artifacts/annotations/${id}/review`, { verdict: "confirmed" }],
    ];
    for (const [method, path, body] of calls) {
      const out = await callRoute(f.db, f.dir, method, path, body, false);
      expect(out.matched).toBe(true);
      expect(out.gateCalls).toBe(1);
      expect(out.replies).toHaveLength(0);
    }
    expect(counts()).toEqual(before);
  });

  it("returns 503 ARTIFACT_LEDGER_NOT_READY for every read route when the ledger tables are absent", async () => {
    const empty = openSqlite(":memory:");
    cleanups.push(() => empty.close());
    const dir = mkdtempSync(join(tmpdir(), "sf-int-artifact-empty-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    for (const path of ["/n1/artifacts/snapshots/d", "/n1/deliveries/d/annotations", "/n1/deliveries/d/adoption-context"]) {
      const out = await callRoute(empty, dir, "GET", path);
      expect(out.matched).toBe(true);
      expect(out.replies[0]).toMatchObject({
        status: 503, ok: false, error: { code: "ARTIFACT_LEDGER_NOT_READY", message: "快照账本尚未初始化" },
      });
    }
    expect(empty.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'sf_artifact%'").all()).toEqual([]);
  });

  it("returns false for neighbouring or non-exact paths without calling the owner gate or sending", async () => {
    const f = ledgerFixture();
    const misses = [
      ["GET", "/n1/artifacts/snapshots"], ["POST", "/n1/artifacts/snapshots/d"],
      ["GET", "/n1/deliveries/d/annotations/extra"], ["POST", "/n1/deliveries/d/adoption-context"],
      ["POST", "/n1/artifacts/annotations/id/review/extra"], ["GET", "/n1/artifacts/annotations/id/review"],
      ["DELETE", "/n1/artifacts/snapshots/d"], ["GET", "/n1/projects/p"], ["POST", "/n1/deliveries/d/annotation"],
    ] as const;
    for (const [method, path] of misses) {
      const out = await callRoute(f.db, f.dir, method, path, {});
      expect(out.matched, `${method} ${path}`).toBe(false);
      expect(out.replies).toHaveLength(0);
      expect(out.gateCalls).toBe(0);
    }
  });
});
