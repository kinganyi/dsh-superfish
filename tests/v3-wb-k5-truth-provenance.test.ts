import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/domain/hashing";
import { ensureMigrations } from "../src/storage/migrator";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { TruthProvenanceStore, hammingDistance64, truthSimHash, type PublishNodeInput } from "../src/storage/truth-provenance-store";
import { VaultStudyStore } from "../src/storage/vault-study-store";
import { createTruthProvenanceRouter, TRUTH_PROVENANCE_PREFIX } from "../src/host/routes/truth-provenance-routes";

const control = fileURLToPath(new URL("../src/storage/migrations/control/", import.meta.url));
const formal = readdirSync(control).filter(name => /^\d+_.+\.sql$/.test(name)).sort((a, b) => parseInt(a) - parseInt(b));
const draftDir = fileURLToPath(new URL("../migration-handoff/wb-k5/", import.meta.url));
const drafts = ["0064_v79_truth_provenance_tombstones.sql.draft", "0065_v80_vault_study.sql.draft"]
  .map(name => readFileSync(join(draftDir, name), "utf8"));
function initialize(db: SqlDatabase) {
  db.exec("PRAGMA foreign_keys = ON");
  // Use the real runner for legacy table-rebuild directives. Verify exactly which files it actually executed.
  ensureMigrations(db, "control");
  expect(formal.length).toBeGreaterThan(0);
  expect(db.prepare("SELECT name FROM sf_migrations ORDER BY version").all().map(r => r.name)).toEqual(formal);
  expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
  // Drafts 0064/0065 are now formal migrations in src/storage/migrations/control and were applied by ensureMigrations above.
  void drafts;
}
const attribution = { actor: "human:editor", onBehalfOf: "human:owner", delegationRef: "test:truth" };
const change = { ...attribution, reason: "核对来源" };
const note = { noteId: "note", title: "鲸鱼", bodyMd: "海蓝色的封面", tags: ["插画"], actor: attribution.actor };
const node = (nodeId: string, content = `来源 ${nodeId}`): PublishNodeInput => ({
  ...attribution, nodeId, content, nodeKind: "fact", originKind: "human_utterance",
});
function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  expect(result).toMatchObject({ ok: true });
  return result as Extract<T, { ok: true }>;
}
let db: SqlDatabase, truth: TruthProvenanceStore, vault: VaultStudyStore;
let route: ReturnType<typeof createTruthProvenanceRouter>;
function derive(id: string, parents: string[], originKind: PublishNodeInput["originKind"] = "model_inferred") {
  return ok(truth.deriveChild({ ...node(id), parentIds: parents, originKind }));
}
function forgetText(text: string) {
  ok(truth.publishNode(node("root", text)));
  return ok(truth.forgetNode("root", change)).tombstoneIds[0];
}
function call(path: string, body?: unknown, isOwner = true, method = "POST") {
  return route({ path: TRUTH_PROVENANCE_PREFIX + path, method, body, isOwner });
}
beforeEach(() => {
  db = openSqlite(":memory:");
  initialize(db);
  truth = new TruthProvenanceStore(db);
  vault = new VaultStudyStore(db);
  route = createTruthProvenanceRouter({ truth, vault });
});
afterEach(() => {
  try {
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.isTransaction).toBe(false);
  } finally { db.close(); }
});

describe("control migration handoff", () => {
  it("applies every control migration then both drafts with valid tables, indexes, integrity and references", () => {
    const objects = db.prepare("SELECT name FROM sqlite_schema").all().map(row => row.name);
    expect(objects).toEqual(expect.arrayContaining(["sf_truth_nodes", "sf_truth_node_revisions", "sf_truth_edges",
      "sf_forgotten_tombstones", "sf_vault_notes", "sf_vault_note_versions", "sf_vault_note_links", "sf_kg_entities",
      "sf_kg_relations", "idx_sf_truth_nodes_status", "idx_sf_truth_nodes_sha", "idx_sf_truth_edges_child",
      "idx_sf_forgotten_normalized", "idx_sf_forgotten_band1", "idx_sf_forgotten_band2", "idx_sf_forgotten_band3", "idx_sf_forgotten_band4"]));
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => db.prepare(`INSERT INTO sf_truth_edges VALUES ('e','missing','other','supports','t')`).run()).toThrow(/FOREIGN KEY/);
  });
  it("observes committed heads across two real connections and rejects outdated versions", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-k5-"));
    const file = join(dir, "control.sqlite");
    const first = openSqlite(file);
    try {
      initialize(first);
      const other = openSqlite(file);
      try {
        const a = new TruthProvenanceStore(first), b = new TruthProvenanceStore(other);
        ok(a.publishNode(node("s")));
        const prior = b.getNode("s")!.version;
        ok(a.reviseNode("s", { ...change, newContent: "最新内容", expectedVersion: prior }));
        expect(b.reviseNode("s", { ...change, newContent: "并发旧内容", expectedVersion: prior })).toEqual({ ok: false, code: "VERSION_CONFLICT" });
        expect(b.getNode("s")).toMatchObject({ content: "最新内容", version: 2, revisionCount: 2 });
        expect(other.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally { other.close(); }
    } finally {
      first.close();
      if (dirname(resolve(dir)) !== resolve(tmpdir()) || !basename(dir).startsWith("sf-k5-")) throw new Error("unexpected test directory");
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("provenance ledger", () => {
  it("requires complete attribution and creates exactly one initial revision with the default recorder", () => {
    for (const field of ["actor", "onBehalfOf", "delegationRef", "recordedBy"]) {
      expect(truth.publishNode({ ...node("a"), [field]: "  " })).toEqual({ ok: false, code: "ATTRIBUTION_REQUIRED" });
    }
    expect(truth.publishNode({ ...node("a"), onBehalfOf: undefined }).ok).toBe(false);
    expect(truth.publishNode({ ...node("a"), delegationRef: undefined }).ok).toBe(false);
    expect(truth.getNode("a")).toBeNull();
    ok(truth.publishNode(node("a")));
    expect(truth.publishNode(node("a"))).toEqual({ ok: false, code: "NODE_ALREADY_EXISTS" });
    expect(truth.getNode("a")).toMatchObject({ version: 1, status: "active", revisionCount: 1 });
    expect(db.prepare("SELECT recorded_by FROM sf_truth_nodes").get()?.recorded_by).toBe("super-agent-pm");
  });
  it("inherits the smallest confidence, deduplicates sources and stores all direct links", () => {
    ok(truth.publishNode({ ...node("a"), confidence: 0.49 }));
    ok(truth.publishNode({ ...node("b"), confidence: 0.91 }));
    const result = ok(truth.deriveChild({ ...node("c"), originKind: "model_inferred", parentIds: ["a", "b", "a"], relation: "summarizes" }));
    expect(result.confidence).toBe(0.49);
    expect(result.edgeIds).toHaveLength(2);
    expect(truth.getProvenanceChain("b")?.children).toMatchObject([{ nodeId: "c", relation: "summarizes" }]);
    expect(derive("d", ["b"]).confidence).toBe(0.8);
  });
  it("rejects a missing parent and a self-reference without leaving partial children", () => {
    ok(truth.publishNode(node("a")));
    expect(truth.deriveChild({ ...node("b"), parentIds: ["a", "missing"] })).toMatchObject({ code: "NODE_NOT_FOUND" });
    expect(truth.deriveChild({ ...node("b"), parentIds: ["a", "b"] })).toMatchObject({ code: "PROVENANCE_CYCLE" });
    expect(truth.getNode("b")).toBeNull();
    expect(truth.getProvenanceChain("a")?.children).toEqual([]);
  });
  it("rolls back node, initial revision and first edge when the second edge fails", () => {
    ok(truth.publishNode(node("a"))); ok(truth.publishNode(node("b")));
    db.exec(`CREATE TEMP TRIGGER stop_second BEFORE INSERT ON sf_truth_edges WHEN NEW.parent_node_id='b'
      BEGIN SELECT RAISE(ABORT,'stop_second'); END`);
    expect(() => truth.deriveChild({ ...node("c"), parentIds: ["a", "b"] })).toThrow(/stop_second/);
    expect(truth.getNode("c")).toBeNull();
    expect(db.prepare("SELECT count(*) AS n FROM sf_truth_node_revisions").get()?.n).toBe(2);
    expect(db.prepare("SELECT count(*) AS n FROM sf_truth_edges").get()?.n).toBe(0);
  });
  it("rejects self loops and indirect cycles across all relation kinds while replaying edges idempotently", () => {
    for (const id of ["a", "b", "c"]) ok(truth.publishNode(node(id)));
    const edge = ok(truth.linkEdge("a", "b", "supports"));
    expect(truth.linkEdge("a", "b", "supports")).toEqual(edge);
    ok(truth.linkEdge("b", "c", "summarizes"));
    expect(truth.linkEdge("a", "a", "derived_from")).toEqual({ ok: false, code: "PROVENANCE_CYCLE" });
    expect(truth.linkEdge("c", "a", "derived_from")).toEqual({ ok: false, code: "PROVENANCE_CYCLE" });
    expect(truth.getProvenanceChain("c")?.edges).toHaveLength(2);
  });
  it("respects CAS and preserves all original snapshots after two revisions", () => {
    ok(truth.publishNode(node("a", "第一版")));
    ok(truth.reviseNode("a", { ...change, newContent: "第二版", expectedVersion: 1 }));
    expect(truth.reviseNode("a", { ...change, newContent: "过期提交", expectedVersion: 1 })).toEqual({ ok: false, code: "VERSION_CONFLICT" });
    expect(truth.getNode("a")).toMatchObject({ version: 2, content: "第二版", revisionCount: 2 });
    ok(truth.reviseNode("a", { ...change, newContent: "第三版", expectedVersion: 2 }));
    expect(truth.getNode("a")).toMatchObject({ version: 3, contentSha256: sha256Hex("第三版"), revisionCount: 3 });
    expect(db.prepare("SELECT content FROM sf_truth_node_revisions ORDER BY version").all().map(r => r.content))
      .toEqual(["第一版", "第二版", "第三版"]);
    expect(() => db.exec("UPDATE sf_truth_node_revisions SET content='x' WHERE version=1")).toThrow(/IMMUTABLE/);
    expect(() => db.exec("DELETE FROM sf_truth_node_revisions WHERE version=2")).toThrow(/IMMUTABLE/);
  });
  it("propagates through manual edits and diamonds, skips supports and preserves human status", () => {
    ok(truth.publishNode(node("a")));
    derive("b", ["a"], "corpus_derived"); derive("c", ["a"], "manual_edit");
    derive("d", ["b", "c"]); derive("e", ["c"], "imported_doc"); derive("f", ["c"], "human_utterance");
    ok(truth.publishNode(node("g"))); ok(truth.linkEdge("a", "g", "supports"));
    const result = ok(truth.reviseNode("a", { ...change, expectedVersion: 1, newContent: "修订" }));
    expect(result.staleIds.sort()).toEqual(["b", "d", "e"]);
    expect(result.manualReviewRequiredIds.sort()).toEqual(["c", "f"]);
    for (const id of ["c", "f", "g"]) expect(truth.getNode(id)).toMatchObject({ status: "active", content: `来源 ${id}`, version: 1 });
    for (const id of ["b", "d", "e"]) expect(truth.getNode(id)).toMatchObject({ status: "stale", staleReason: "UPSTREAM_REVISED:a" });
    expect(truth.getNode("d")?.taintSources).toEqual([{ nodeId: "b", status: "stale" }]);
    expect(derive("h", ["b"])).toMatchObject({ status: "stale", staleReason: "UPSTREAM_TAINTED:b" });
    expect(db.prepare("SELECT status FROM sf_truth_node_revisions WHERE node_id='h'").get()?.status).toBe("stale");
  });
});

describe("forgotten content admission", () => {
  const text = "Blue Horizon 雨后的山谷在清晨慢慢亮起来，远处的海水呈现浅蓝色。";
  it("rejects exact and whitespace/case-normalized machine re-learning without inserting a node", () => {
    const id = forgetText(text);
    const row = db.prepare("SELECT * FROM sf_forgotten_tombstones WHERE tombstone_id=?").get(id)!;
    expect(row.content_sha256).toBe(sha256Hex(text));
    expect(row.normalized_sha256).toBe(sha256Hex(text.toLowerCase()));
    expect(row.simhash).toMatch(/^[0-9a-f]{16}$/);
    for (const content of [text, "  BLUE   HORIZON\r\n" + text.slice(13) + "  "]) {
      expect(truth.publishNode({ ...node("x", content), originKind: "corpus_derived" }))
        .toEqual({ ok: false, code: "FORGOTTEN_CONTENT_REVIVED", matchedTombstoneId: id });
    }
    expect(truth.getNode("x")).toBeNull();
  });
  it("matches a near duplicate with different punctuation and both distinct cryptographic fingerprints", () => {
    const id = forgetText(text), near = text.replace("，", "；").replace("。", "！");
    expect(sha256Hex(text)).not.toBe(sha256Hex(near));
    expect(sha256Hex(text.toLowerCase())).not.toBe(sha256Hex(near.toLowerCase()));
    expect(hammingDistance64(truthSimHash(text), truthSimHash(near))).toBeLessThanOrEqual(3);
    expect(truth.publishNode({ ...node("x", near), originKind: "model_inferred" })).toEqual({
      ok: false, code: "FORGOTTEN_CONTENT_REVIVED", matchedTombstoneId: id,
    });
  });
  it("matches exactly three changed bits across separate bands, but not four", () => {
    const id = forgetText("另一种语言的笔记"), sig = truthSimHash(text);
    expect(hammingDistance64("ffffffffffffffff", "0000000000000000")).toBe(64);
    for (const mask of [0x0001000100010000n, 0x0001000100000001n, 0x0001000000010001n, 0x0000000100010001n, 0xfn]) {
      const modified = (BigInt("0x" + sig) ^ mask).toString(16).padStart(16, "0");
      const distance = mask === 0xfn ? 4 : 3;
      expect(hammingDistance64(modified, sig)).toBe(distance);
      db.prepare("UPDATE sf_forgotten_tombstones SET simhash=? WHERE tombstone_id=?").run(modified, id);
      const result = truth.publishNode({ ...node("candidate", text), originKind: "model_inferred" });
      if (distance === 3) expect(result).toMatchObject({ ok: false, code: "FORGOTTEN_CONTENT_REVIVED" });
      else ok(result);
    }
  });
  it("admits deliberate human restatements, manual edits and imports with a warning", () => {
    const id = forgetText(text);
    for (const originKind of ["human_utterance", "manual_edit", "imported_doc"] as const) {
      expect(truth.publishNode({ ...node(originKind, text), originKind }))
        .toMatchObject({ ok: true, warnings: ["MATCHES_FORGOTTEN_TOMBSTONE"], matchedTombstoneId: id });
    }
  });
  it("also checks derived and revised automatic content against the active blocks", () => {
    ok(truth.publishNode({ ...node("other", "夜空中落下一颗流星"), originKind: "model_inferred" }));
    forgetText(text);
    expect(truth.deriveChild({ ...node("x", text), originKind: "corpus_derived", parentIds: ["other"] }))
      .toMatchObject({ code: "FORGOTTEN_CONTENT_REVIVED" });
    expect(truth.reviseNode("other", { ...change, expectedVersion: 1, newContent: text })).toMatchObject({ code: "FORGOTTEN_CONTENT_REVIVED" });
    expect(truth.getNode("other")?.version).toBe(1);
  });
  it("cascades only to unsupported machine content; retains independent evidence and manual work", () => {
    ok(truth.publishNode(node("root"))); ok(truth.publishNode(node("safe")));
    derive("solo", ["root"], "corpus_derived"); derive("two", ["root", "safe"]);
    derive("manual", ["root"], "manual_edit"); derive("human", ["solo"], "human_utterance");
    const result = ok(truth.forgetNode("root", change));
    expect(result.forgottenIds.sort()).toEqual(["root", "solo"]);
    expect(result.tombstoneIds).toHaveLength(2);
    expect(result.staleIds).toEqual(["two"]);
    expect(result.manualReviewRequiredIds.sort()).toEqual(["human", "manual"]);
    expect(truth.getNode("two")?.status).toBe("stale");
    expect(truth.getNode("manual")).toMatchObject({ status: "active", taintedByUpstream: true });
    expect(truth.getNode("human")?.status).toBe("active");
    expect(truth.getNode("solo")?.status).toBe("forgotten");
    expect(truth.listTombstones().map(t => t.sourceNodeId).sort()).toEqual(["root", "solo"]);
    expect(truth.publishNode({ ...node("new", "来源 solo"), originKind: "model_inferred" })).toMatchObject({ code: "FORGOTTEN_CONTENT_REVIVED" });
    expect(derive("later", ["root"]).status).toBe("stale");
  });
  it("does not treat a later BFS branch or an indirectly tainted source as healthy independent evidence", () => {
    ok(truth.publishNode(node("root"))); ok(truth.publishNode(node("old")));
    derive("z", ["root"]); derive("a", ["root", "z"]);
    derive("other", ["old"]); derive("child", ["root", "other"]);
    ok(truth.forgetNode("old", { ...change, cascadeDerived: false }));
    expect(ok(truth.forgetNode("root", change)).forgottenIds.sort()).toEqual(["a", "child", "root", "z"]);
    expect(truth.listTombstones()).toHaveLength(5);
  });
  it("detects forgotten ancestors beyond visible depth even if the immediate parent is active", () => {
    ok(truth.publishNode(node("root"))); derive("parent", ["root"]); derive("leaf", ["parent"]);
    ok(truth.forgetNode("root", { ...change, cascadeDerived: false }));
    expect(truth.getNode("parent")?.status).toBe("active");
    const chain = truth.getProvenanceChain("leaf", 1)!;
    expect(chain.ancestors.map(a => a.nodeId)).toEqual(["parent"]);
    expect(chain).toMatchObject({ taintedByUpstream: true, taintSources: [{ nodeId: "root", status: "forgotten" }] });
    expect(truth.getNode("leaf", { checkUpstream: false })).toMatchObject({ status: "active", taintedByUpstream: true });
    expect(truth.listNodes({ status: "active" }).every(n => n.taintedByUpstream)).toBe(true);
  });
  it("atomically lifts once with a four-field audit event but never revives the old source", () => {
    const id = forgetText(text);
    const opts = { ...change, reason: "重新允许", now: "2026-12-25T00:00:00.000Z" };
    ok(truth.liftTombstone(id, opts)); ok(truth.liftTombstone(id, change));
    expect(truth.listTombstones()).toHaveLength(0);
    expect(db.prepare("SELECT lifted_at,lifted_by,lift_reason FROM sf_forgotten_tombstones WHERE tombstone_id=?").get(id))
      .toEqual({ lifted_at: opts.now, lifted_by: opts.actor, lift_reason: opts.reason });
    expect(db.prepare("SELECT actor_id,on_behalf_of,recorded_by,delegation_ref FROM sf_audit WHERE target_id=?").all(id))
      .toEqual([{ actor_id: opts.actor, on_behalf_of: opts.onBehalfOf, recorded_by: "super-agent-pm", delegation_ref: opts.delegationRef }]);
    ok(truth.publishNode({ ...node("new", text), originKind: "model_inferred" }));
    expect(truth.getNode("root")?.status).toBe("forgotten");
    ok(truth.reviseNode("root", { ...change, expectedVersion: 1, newContent: text }));
    expect(truth.getNode("root")?.status).toBe("active");
  });
  it("rolls back the lift if audit persistence fails", () => {
    const id = forgetText(text);
    db.exec("CREATE TEMP TRIGGER stop_audit BEFORE INSERT ON sf_audit BEGIN SELECT RAISE(ABORT,'stop_audit'); END");
    expect(() => truth.liftTombstone(id, change)).toThrow(/stop_audit/);
    expect(truth.listTombstones()).toHaveLength(1);
  });
});

describe("vault notes and evidence", () => {
  it("restores a historical snapshot as a new version, with CAS and immutable prior content", () => {
    ok(vault.createNote(note));
    ok(vault.updateNote("note", { expectedVersion: 1, title: "第二版", tags: [], bodyMd: "", actor: "editor" }));
    expect(vault.updateNote("note", { expectedVersion: 1, title: "旧提交", actor: "editor" })).toEqual({ ok: false, code: "VERSION_CONFLICT" });
    expect(ok(vault.restoreVersion("note", 1, "editor")).currentVersion).toBe(3);
    expect(vault.getNote("note")).toMatchObject({ title: note.title, tags: note.tags, bodyMd: note.bodyMd, currentVersion: 3 });
    expect(vault.getNote("note", 1)).toMatchObject({ version: 1, title: note.title, bodyMd: note.bodyMd });
    expect(vault.getNote("note", 2)).toMatchObject({ version: 2, title: "第二版", bodyMd: "", tags: [] });
    expect(vault.restoreVersion("note", 8, "editor")).toMatchObject({ code: "VERSION_NOT_FOUND" });
    expect(() => db.exec("DELETE FROM sf_vault_note_versions")).toThrow(/IMMUTABLE/);
    expect(() => db.exec("UPDATE sf_vault_note_versions SET title='a'")).toThrow(/IMMUTABLE/);
  });
  it("combines Chinese terms across title and body, exact tags, folders, pagination and archive filters", () => {
    ok(vault.createNote({ ...note, folder: "草图" }));
    ok(vault.createNote({ ...note, noteId: "b", folder: "草图", tags: ["插画师"] }));
    ok(vault.createNote({ ...note, noteId: "c", title: "手绘", folder: "草图" }));
    const query = "鲸鱼  海蓝色";
    expect(vault.searchNotes({ query, folder: "草图", tag: "插画" })).toMatchObject({ total: 1, items: [{ noteId: "note" }] });
    expect(vault.searchNotes({ query, offset: 1, limit: 1 })).toMatchObject({ total: 2, offset: 1, limit: 1 });
    expect(vault.searchNotes({ query, folder: "其他" }).total).toBe(0);
    ok(vault.archiveNote("note"));
    expect(vault.searchNotes({ query }).total).toBe(1);
    expect(vault.searchNotes({ query, includeArchived: true }).total).toBe(2);
  });
  it("treats LIKE metacharacters literally and avoids deep expression trees", () => {
    ok(vault.createNote(note));
    ok(vault.createNote({ ...note, noteId: "match", bodyMd: "100%_!" }));
    expect(vault.searchNotes({ query: "%_!" }).items.map(n => n.noteId)).toEqual(["match"]);
    expect(vault.searchNotes({ query: Array.from({ length: 1200 }, (_, i) => `词${i}`).join(" ") }).total).toBe(0);
  });
  it("keeps source links idempotent and rolls back a note if its initial source is missing", () => {
    expect(vault.createNote({ ...note, sourceTruthNodeId: "absent" })).toMatchObject({ code: "NODE_NOT_FOUND" });
    expect(vault.getNote("note")).toBeNull();
    ok(truth.publishNode(node("root"))); ok(vault.createNote({ ...note, sourceTruthNodeId: "root" }));
    const linkId = ok(vault.attachSourceLink({ noteId: "note", targetKind: "truth_node", targetRef: "root" })).linkId;
    expect(vault.listSourceLinks("note")).toMatchObject([{ linkId, targetKind: "truth_node", targetRef: "root" }]);
  });
  it("reuses a whitespace-insensitive entity and requires real evidence even for repeated relations", () => {
    const a = ok(vault.upsertEntity({ name: " Blue Sky ", entityType: "work" })).entityId;
    expect(ok(vault.upsertEntity({ name: "bluesKY", entityType: "work" })).entityId).toBe(a);
    const b = ok(vault.upsertEntity({ name: "作者", entityType: "person" })).entityId;
    const edge = { subjectId: a, predicate: "作者是", objectId: b };
    for (const evidence of [{}, { evidenceNoteId: "missing" }, { truthNodeId: "missing" }, { evidenceNoteId: "  " }]) {
      expect(vault.upsertRelation({ ...edge, ...evidence })).toEqual({ ok: false, code: "EVIDENCE_REQUIRED" });
    }
    ok(vault.createNote(note)); ok(truth.publishNode(node("source")));
    const rel = ok(vault.upsertRelation({ ...edge, evidenceNoteId: "note" }));
    expect(vault.upsertRelation({ ...edge, evidenceNoteId: "note", truthNodeId: "absent" })).toMatchObject({ code: "EVIDENCE_REQUIRED" });
    expect(vault.upsertRelation({ ...edge, truthNodeId: "source" })).toEqual(rel);
    expect(vault.getNeighbors(b)).toMatchObject([{ entityId: a, evidenceNoteId: "note", relId: rel.relId }]);
    ok(vault.retractRelation(rel.relId));
    expect(vault.getNeighbors(a)).toEqual([]);
    expect(db.prepare("SELECT status FROM sf_kg_relations").get()?.status).toBe("retracted");
    expect(vault.upsertRelation({ ...edge, truthNodeId: "source" })).toEqual(rel);
    expect(vault.getNeighbors(a)).toMatchObject([{ entityId: b, evidenceNoteId: null, truthNodeId: "source", relId: rel.relId }]);
  });
});

describe("truth route", () => {
  it("requires strict owner identity for every POST and the block listing before parsing any body", () => {
    for (const path of ["/nodes", "/nodes/publish", "/nodes/derive", "/edges", "/nodes/a/revise", "/nodes/a/forget", "/tombstones/x/lift",
      "/notes", "/notes/n/update", "/notes/n/restore", "/notes/n/archive", "/notes/n/links", "/entities", "/relations", "/relations/r/retract"]) {
      expect(call(path, { isOwner: true }, false)).toMatchObject({ status: 403, body: { ok: false, data: null, error: { code: "OWNER_REQUIRED" } } });
    }
    expect(call("/tombstones?all=1", undefined, false, "GET").status).toBe(403);
    expect(call("/tombstones", undefined, true, "GET").status).toBe(200);
    expect(call("/nodes", node("a"), "true" as unknown as boolean).status).toBe(403);
    expect(truth.listNodes()).toEqual([]);
  });
  it("maps validation, absence and conflicts to 400/404/409, with no database diagnostics", () => {
    expect(call("/nodes", {}).status).toBe(400);
    expect(call("/nodes/unknown", undefined, true, "GET").status).toBe(404);
    expect(call("/nodes/bad%", undefined, true, "GET").status).toBe(400);
    expect(call("/nodes", node("root"))).toMatchObject({ status: 200, body: { ok: true, data: { nodeId: "root" }, error: null } });
    const cycle = call("/edges", { parentNodeId: "root", childNodeId: "root", relation: "supports" });
    const conflict = call("/nodes/root/revise", { ...change, expectedVersion: 2, newContent: "修订" });
    expect(call("/nodes/root/forget", change).status).toBe(200);
    const blocked = call("/nodes", { ...node("x", "来源 root"), originKind: "corpus_derived" });
    for (const response of [cycle, conflict, blocked]) {
      expect(response.status).toBe(409);
      expect(JSON.stringify(response)).not.toMatch(/sqlite|select |insert /i);
    }
    expect(blocked.body.error?.code).toBe("FORGOTTEN_CONTENT_REVIVED");
    expect(call("/nodes/root/chain", undefined, false, "GET").body.data).toMatchObject({ node: { status: "forgotten", content: null } });
  });
  it("round-trips note routes and reports document validation failures", () => {
    expect(call("/notes", note).status).toBe(200);
    expect(call("/notes/note/update", { actor: note.actor, expectedVersion: 1, title: "新稿" }).status).toBe(200);
    expect(call("/notes/note/restore", { targetVersion: 1, actor: note.actor }).body.data).toMatchObject({ currentVersion: 3 });
    expect(call("/notes?query=鲸鱼&tag=插画", undefined, true, "GET").body.data).toMatchObject({ total: 1 });
    expect(call("/notes?offset=abc", undefined, true, "GET").status).toBe(400);
    expect(call("/relations", { subjectId: "a", objectId: "b", predicate: "相关" }).body.error?.code).toBe("EVIDENCE_REQUIRED");
  });
  it("replaces an unexpected database error with a fixed message", () => {
    db.exec(`CREATE TEMP TRIGGER stop_write BEFORE INSERT ON sf_truth_nodes BEGIN SELECT RAISE(ABORT,'SQLITE local detail'); END`);
    const response = call("/nodes", node("n"));
    expect(response).toEqual({ status: 500, body: { ok: false, data: null, error: { code: "INTERNAL_ERROR", message: "暂时无法处理，请稍后再试" } } });
    expect(truth.getNode("n")).toBeNull();
  });
});
