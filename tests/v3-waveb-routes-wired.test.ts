import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, verifyMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { getOrCreateSampleV3Runtime, handleSampleV3Request } from "../src/host/routes/sample-v3-dispatch.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

function makeResCapture() {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
  let status = 0;
  const res = stream as unknown as import("node:http").ServerResponse & { __status: () => number; __text: () => string };
  let ended = false;
  Object.defineProperty(res, "writableEnded", { get: () => ended, configurable: true });
  res.writeHead = ((code: number) => { status = code; return res; }) as unknown as typeof res.writeHead;
  const origEnd = res.end.bind(res);
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined && chunk !== null) chunks.push(Buffer.from(String(chunk)));
    ended = true;
    origEnd();
    return res;
  }) as unknown as typeof res.end;
  res.__status = () => status;
  res.__text = () => Buffer.concat(chunks).toString("utf8");
  return res;
}

async function callDispatch(db: SqlDatabase, dir: string, method: string, url: string, isOwner: boolean, body?: unknown) {
  const runtime = getOrCreateSampleV3Runtime({ db, dataDir: dir });
  const res = makeResCapture();
  const req = new PassThrough() as unknown as import("node:http").IncomingMessage & { method: string; url: string; headers: Record<string, string> };
  (req as unknown as { method: string }).method = method;
  (req as unknown as { url: string }).url = url;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  const rctx = {
    req, res, peer: undefined, method, subpath: "/v3" + url.slice("/superfish/api/v3".length), seg: [],
    sp: new URLSearchParams(), isOwner,
    readJsonBodyOrReply: async () => ({ body: body ?? {}, rawText: JSON.stringify(body ?? {}) }),
  } as unknown as RouteContext;
  await handleSampleV3Request(runtime, rctx);
  let parsed: any = null;
  try { parsed = JSON.parse(res.__text()); } catch { /* ignore */ }
  return { status: res.__status(), text: res.__text(), json: parsed };
}

function withWalDb(fn: (db: SqlDatabase, dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = mkdtempSync(join(tmpdir(), "sf-waveb-integ-"));
  const db = openSqlite(join(dir, "control.sqlite"));
  const done = () => { try { db.close(); } catch { /* ignore */ } try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } };
  try {
    const r = fn(db, dir);
    if (r && typeof (r as Promise<void>).then === "function") return (r as Promise<void>).finally(done);
    done();
  } catch (e) { done(); throw e; }
}

describe("Wave B kernels integrated into unified v3 dispatch", () => {
  it("formal migrations 56..65 apply cleanly on top of 55 with verifyMigrations ok and new tables present", () => withWalDb((db) => {
    const m = ensureMigrations(db, "control");
    expect(m.version).toBe(Math.max(...loadMigrations("control").map((x) => x.version)));
    const v = verifyMigrations(db, "control");
    expect(v.ok).toBe(true);
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
    for (const t of ["sf_session_ledger", "sf_orch_runs", "sf_orch_steps", "sf_sup_units", "sf_sup_leadership", "sf_backup_runs", "sf_external_roots", "sf_capability_catalog", "sf_capability_policy_rules", "sf_capability_decision_audit", "sf_truth_nodes", "sf_forgotten_tombstones", "sf_vault_notes", "sf_kg_relations", "sf_partner_onboarding_sagas", "sf_partner_saga_events", "sf_handoff_receipts", "sf_loop_guard_chains", "sf_loop_guard_grants", "sf_ingest_batch_runs", "sf_ingest_candidates", "sf_runtime_node_catalog", "sf_runtime_models", "sf_runtime_probe_runs", "sf_runtime_assist_plans", "sf_self_focus", "sf_self_promises", "sf_self_attention_rules", "sf_self_attention_events"]) {
      expect(tables.has(t), t).toBe(true);
    }
    expect(String(db.prepare("PRAGMA integrity_check").get().integrity_check)).toBe("ok");
  }));

  it("new kernel prefixes reach their routers through unified dispatch instead of sample1 404, with owner gates enforced", async () => {
    await withWalDb(async (db, dir) => {
      ensureMigrations(db, "control");
      const capList = await callDispatch(db, dir, "GET", "/superfish/api/v3/capabilities", false);
      expect(capList.status).toBe(200);
      expect(capList.json?.ok).toBe(true);

      const storageRootsOwner = await callDispatch(db, dir, "GET", "/superfish/api/v3/storage/roots", true);
      expect(storageRootsOwner.status).toBe(200);
      const storageRootsNonOwner = await callDispatch(db, dir, "GET", "/superfish/api/v3/storage/roots", false);
      expect(storageRootsNonOwner.status).toBe(403);

      const capSyncNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/capabilities/sync", false, { list: [] });
      expect(capSyncNonOwner.status).toBe(403);

      const truthNodesNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/truth/nodes", false, { nodeId: "n1" });
      expect(truthNodesNonOwner.status).toBe(403);

      const sessionsNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/orchestration/sessions", false, { sessionUid: "s1" });
      expect(sessionsNonOwner.status).toBe(403);
      expect(sessionsNonOwner.json?.error?.code).toBe("OWNER_REQUIRED");

      const sessionsOwnerList = await callDispatch(db, dir, "GET", "/superfish/api/v3/orchestration/sessions", false);
      expect(sessionsOwnerList.status).toBe(200);
      expect(sessionsOwnerList.json?.ok).toBe(true);
      const handoffNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/handoff/create", false, { handoffId: "h1" });
      expect(handoffNonOwner.status).toBe(403);

      const provNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/provisioning/partner-saga/start", false, {});
      expect(provNonOwner.status).toBe(403);

      const ingestNonOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/ingest-batches/create-preview", false, {});
      expect(ingestNonOwner.status).toBe(403);

      const previewOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/provisioning/placement-preview/preview", true, {
        actor: "owner", onBehalfOf: "human:owner", recordedBy: "super-agent-pm", delegationRef: "test:preview",
        targetSessionUids: ["s1"], currentBySession: { s1: { device: "local", agent: "root", model: "m1", busy: false } },
        proposed: { model: "m2" }, mode: "session_override",
      });
      expect(previewOwner.status).toBe(200);

      const handoffOwner = await callDispatch(db, dir, "POST", "/superfish/api/v3/handoff/create", true, {
        handoffId: "h-owner-1", idempotencyKey: "ik-owner-1", targetKind: "session", targetRef: "sess-t1",
        excerptText: "测试交接摘录", originActor: "bot-a", onBehalfOf: "human:owner", recordedBy: "super-agent-pm", delegationRef: "test:handoff",
      });
      expect(handoffOwner.status).toBe(200);
      const runtimeSummary = await callDispatch(db, dir, "GET", "/superfish/api/v3/runtime", false);
      expect(runtimeSummary.status).toBe(200);
      expect(runtimeSummary.json?.data?.nodeCount).toBe(0);

      const focusOwner = await callDispatch(db, dir, "GET", "/superfish/api/v3/self-continuity/focus", true);
      expect(focusOwner.status).toBe(200);

      const focusNonOwnerPost = await callDispatch(db, dir, "POST", "/superfish/api/v3/self-continuity/focus", false, { subjectId: "x" });
      expect(focusNonOwnerPost.status).toBe(403);
    });
  });
});
