// @vitest-environment node
/**
 * K-S3-02 (S3 R2) real-stack regression: real SqliteStorage + SuperfishEngine + real
 * POST /memories route handler. A superseded memory version must inherit the predecessor's
 * sourceRefs at the storage layer (and the route must forward explicit sourceRefs), so edited
 * memories keep their real provenance without any provenance hop2 / supersedes fallback.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../src/domain/hashing.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { tryHandleMemoryVaultRoutes } from "../src/host/routes/memory-vault-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

interface World {
  readonly root: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
}

let activeWorld: World | null = null;

function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "sf-s3-source-refs-"));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  activeWorld = { root, storage, engine };
  return activeWorld;
}

afterEach(() => {
  try {
    activeWorld?.storage.close();
  } catch {
    /* ignore */
  }
  try {
    if (activeWorld?.root) rmSync(activeWorld.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
  activeWorld = null;
});

const SCOPE_ID = "proj-s3-source-refs";
const AT = "2026-12-30T08:00:00.000Z";

/** Seed real corpus rows (hot read handle sees them through SQLite WAL). */
function seedCorpusSources(world: World): void {
  const db = openSqlite(join(world.root, "corpus.sqlite"));
  try {
    db.prepare(
      `INSERT INTO corpus_session (host, session_id, sid8, title, origin, delegation_depth, privacy_tier)
       VALUES ('dsh', 's3-refs-session', 's3refs', 'S3 来源回归会话', 'main', 0, 'project_shared')`,
    ).run();
    const rows: readonly (readonly [number, string, string])[] = [
      [9001, "s3-ref-loc-1", "第一条真实原话：海雾要偏青灰。"],
      [9002, "s3-ref-loc-2", "第二条真实原话：暖色只点三处。"],
    ];
    const insert = db.prepare(
      `INSERT INTO corpus_segment
       (id, host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256,
        byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens, record_kind)
       VALUES (?, 'dsh', 's3-refs-session', ?, 0, 'user', ?, ?, ?, ?, ?, 0, ?, 'utf8', 0, ?, ?, 'dialogue')`,
    );
    for (const [id, loc, text] of rows) {
      const hash = sha256Hex(text);
      insert.run(id, loc, AT, text, text.length, hash, hash, Buffer.byteLength(text, "utf8"), AT, text);
    }
  } finally {
    db.close();
  }
}

/** Three real provenance keys: two corpus segments (string + object syntax) and one vault doc. */
function buildSourceRefs(world: World): { refs: readonly unknown[]; docId: string } {
  const created = world.engine.createVaultDoc({
    relPath: "s3-sources/来源文档.md",
    content: "# 来源文档\n\n真实知识库来源段落。\n",
    aiVisible: true,
    actorId: "owner",
  });
  if (!created.ok) throw new Error(`createVaultDoc failed: ${created.code} ${created.message}`);
  const docId = created.data.docId;
  return {
    refs: [
      "corpus_segment:9001",
      { kind: "corpus_segment", id: "9002" },
      { kind: "vault_doc", id: docId },
    ],
    docId,
  };
}

function writeDirect(
  world: World,
  input: {
    readonly title: string;
    readonly body: string;
    readonly sourceRefs?: readonly unknown[];
    readonly supersedesEntryId?: string;
    readonly kind?: string;
    readonly tags?: readonly string[];
  },
) {
  const res = world.storage.writeMemory({
    scopeKind: "project",
    scopeId: SCOPE_ID,
    kind: (input.kind ?? "preference") as never,
    title: input.title,
    body: input.body,
    tags: [...(input.tags ?? [])],
    ...(input.sourceRefs !== undefined ? { sourceRefs: input.sourceRefs } : {}),
    aiVisible: true,
    ...(input.supersedesEntryId ? { supersedesEntryId: input.supersedesEntryId } : {}),
    createdByKind: "human",
    createdById: "owner",
    origin: "human",
  });
  if (!res.ok) throw new Error(`storage.writeMemory failed: ${res.code} ${res.message}`);
  return res.entry;
}

function memoryDetail(world: World, entryId: string) {
  const res = world.engine.getMemoryDetail(entryId);
  if (!res.ok) throw new Error(`getMemoryDetail failed: ${res.code} ${res.message}`);
  return res.data;
}

function rawRow(world: World, entryId: string): { source_refs_json: string; supersedes_entry_id: string | null; status: string } {
  const row = world.storage.memoryDb
    .prepare("SELECT source_refs_json, supersedes_entry_id, status FROM mem_entries WHERE entry_id = ?")
    .get(entryId) as { source_refs_json: string; supersedes_entry_id: string | null; status: string } | undefined;
  if (!row) throw new Error(`mem_entries row missing: ${entryId}`);
  return row;
}

async function postMemoriesRoute(world: World, body: Record<string, unknown>) {
  const responses: Array<{ status: number; ok: boolean; data: any; error: any }> = [];
  const rctx = {
    method: "POST",
    subpath: "/memories",
    seg: ["memories"],
    sp: new URLSearchParams(),
    deps: { engine: world.engine, memoryDb: world.storage.memoryDb, controlDb: world.storage.controlDb },
    isOwner: true,
    requireOwner: () => true,
    readJsonBodyOrReply: async () => ({ body }),
    actorFromBody: () => "owner",
    panelAttribution: () => ({
      attribution: { onBehalfOf: "owner", recordedBy: "test:route", delegationRef: null },
    }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error });
      return true;
    },
    respondDomain: async (res: any, okStatus = 200) => {
      if (res && res.ok === false) {
        responses.push({ status: 400, ok: false, data: null, error: { code: res.code, message: res.message } });
      } else {
        responses.push({ status: okStatus, ok: true, data: res?.data ?? res, error: null });
      }
    },
  } as unknown as RouteContext;
  const handled = await tryHandleMemoryVaultRoutes(rctx);
  expect(handled).toBe(true);
  expect(responses.length).toBe(1);
  return responses[0]!;
}

function sourceRefEdges(world: World, entryId: string) {
  const prov = world.engine.resolveProvenance2Hop("memory", entryId);
  if (!prov.ok) throw new Error(`resolveProvenance2Hop failed: ${prov.code} ${prov.message}`);
  return {
    graph: prov.data,
    direct: prov.data.hop1.filter((e) => e.rel === "source_ref").map((e) => `${e.node.kind}:${e.node.id}`),
  };
}

describe("K-S3-02 · memory supersede inherits real sourceRefs (real SQLite + real route)", () => {
  it("case 1 — route forwards sourceRefs on v1; superseding via POST /memories without sourceRefs inherits all 3 + supersedes link", async () => {
    const world = makeWorld();
    seedCorpusSources(world);
    const { refs, docId } = buildSourceRefs(world);

    // v1: created through the real route with explicit sourceRefs (route pass-through).
    const createV1 = await postMemoriesRoute(world, {
      scopeKind: "project",
      scopeId: SCOPE_ID,
      kind: "preference",
      title: "海雾配色·v1",
      body: "第一版正文：海雾要偏青灰，暖色只点三处。",
      tags: ["配色"],
      aiVisible: true,
      sourceRefs: refs,
    });
    expect(createV1.status).toBe(201);
    expect(createV1.ok).toBe(true);
    const v1 = createV1.data.entry;
    expect(v1.entryId).toBeTruthy();
    expect(v1.sourceRefs).toEqual(refs);
    expect(memoryDetail(world, v1.entryId).sourceRefs).toEqual(refs);
    expect(JSON.parse(rawRow(world, v1.entryId).source_refs_json)).toEqual(refs);

    // v2: supersede through the real route WITHOUT sourceRefs → store must inherit.
    const createV2 = await postMemoriesRoute(world, {
      scopeKind: "project",
      scopeId: SCOPE_ID,
      kind: "preference",
      title: "海雾配色·v2",
      body: "第二版正文：海雾再收半度，暖色只留窗灯与灯笼。",
      tags: ["配色"],
      aiVisible: true,
      supersedesEntryId: v1.entryId,
    });
    expect(createV2.status).toBe(201);
    expect(createV2.ok).toBe(true);
    const v2 = createV2.data.entry;
    expect(v2.sourceRefs).toEqual(refs);
    expect(memoryDetail(world, v2.entryId).sourceRefs).toEqual(refs);
    const v2Row = rawRow(world, v2.entryId);
    expect(v2Row.status).toBe("active");
    expect(v2Row.supersedes_entry_id).toBe(v1.entryId);
    expect(v2Row.source_refs_json.trim().length).toBeGreaterThan(2);
    expect(JSON.parse(v2Row.source_refs_json)).toEqual(refs);
    expect(rawRow(world, v1.entryId).status).toBe("superseded");

    const links = world.storage.memoryDb
      .prepare("SELECT from_entry_id, to_entry_id, rel FROM mem_links WHERE from_entry_id = ? AND rel = 'supersedes'")
      .all(v2.entryId) as Array<{ from_entry_id: string; to_entry_id: string; rel: string }>;
    expect(links).toContainEqual({ from_entry_id: v2.entryId, to_entry_id: v1.entryId, rel: "supersedes" });

    // Direct provenance edges on the new version (no hop2 fallback needed): all 3 real keys resolve.
    const edges = sourceRefEdges(world, v2.entryId);
    expect(edges.direct).toEqual([
      "corpus_segment:9001",
      "corpus_segment:9002",
      `vault_doc:${docId}`,
    ]);
  });

  it("case 2 — three consecutive edits v1→v2→v3→v4 (including explicit []) keep all original sources", () => {
    const world = makeWorld();
    seedCorpusSources(world);
    const { refs, docId } = buildSourceRefs(world);

    const v1 = writeDirect(world, { title: "海雾配色·v1", body: "第一版正文。", sourceRefs: refs });
    expect(v1.entryId).toBeTruthy();
    const v2 = writeDirect(world, { title: "海雾配色·v2", body: "第二版正文。", supersedesEntryId: v1.entryId });
    const v3 = writeDirect(world, {
      title: "海雾配色·v3",
      body: "第三版正文。",
      supersedesEntryId: v2.entryId,
      sourceRefs: [], // explicit empty list also inherits, same as undefined
    });
    const v4 = writeDirect(world, { title: "海雾配色·v4", body: "第四版正文。", supersedesEntryId: v3.entryId });

    for (const [entry, prev] of [[v2, v1], [v3, v2], [v4, v3]] as const) {
      expect(entry.sourceRefs).toEqual(refs);
      expect(memoryDetail(world, entry.entryId).sourceRefs).toEqual(refs);
      expect(JSON.parse(rawRow(world, entry.entryId).source_refs_json)).toEqual(refs);
      expect(rawRow(world, prev.entryId).status).toBe("superseded");
    }
    expect(rawRow(world, v4.entryId).supersedes_entry_id).toBe(v3.entryId);
    const edges = sourceRefEdges(world, v4.entryId);
    expect(edges.direct).toEqual([
      "corpus_segment:9001",
      "corpus_segment:9002",
      `vault_doc:${docId}`,
    ]);
  });

  it("case 3 — with ≥8 same_scope neighbours (8 links + supersedes before source_refs), v2 still inherits and exposes all 3 sources", () => {
    const world = makeWorld();
    seedCorpusSources(world);
    const { refs, docId } = buildSourceRefs(world);

    const v1 = writeDirect(world, { title: "海雾配色·v1", body: "第一版正文。", sourceRefs: refs });
    // Fill more than 8 active same-scope/same-kind peers so v2 receives the full 8 same_scope links.
    const peers = Array.from({ length: 10 }, (_, idx) =>
      writeDirect(world, { title: `同域同伴 ${idx + 1}`, body: `同域同伴正文 ${idx + 1}。` }),
    );
    expect(peers.length).toBe(10);

    const v2 = writeDirect(world, { title: "海雾配色·v2", body: "第二版正文。", supersedesEntryId: v1.entryId });
    expect(v2.sourceRefs).toEqual(refs);
    expect(memoryDetail(world, v2.entryId).sourceRefs).toEqual(refs);
    expect(JSON.parse(rawRow(world, v2.entryId).source_refs_json)).toEqual(refs);

    const sameScopeLinks = world.storage.memoryDb
      .prepare("SELECT COUNT(*) AS n FROM mem_links WHERE from_entry_id = ? AND rel = 'same_scope'")
      .get(v2.entryId) as { n: number };
    expect(Number(sameScopeLinks.n)).toBe(8);

    const edges = sourceRefEdges(world, v2.entryId);
    expect(edges.direct).toEqual([
      "corpus_segment:9001",
      "corpus_segment:9002",
      `vault_doc:${docId}`,
    ]);
    // The direct provenance is real DB data, not a fake hop2 insertion.
    expect(edges.graph.hop1.some((e) => e.rel === "supersedes" && e.node.id === v1.entryId)).toBe(true);
    expect(edges.graph.hop1.some((e) => e.rel === "source_ref")).toBe(true);
  });

  it("case 4 — explicit non-empty sourceRefs wins on supersede; plain new memories still start with []; non-array route input is ignored", async () => {
    const world = makeWorld();
    seedCorpusSources(world);
    const { refs, docId } = buildSourceRefs(world);

    const v1 = writeDirect(world, { title: "海雾配色·v1", body: "第一版正文。", sourceRefs: refs });
    const explicitOnly = [{ kind: "vault_doc", id: docId }];
    const v2 = writeDirect(world, {
      title: "海雾配色·v2",
      body: "第二版正文。",
      supersedesEntryId: v1.entryId,
      sourceRefs: explicitOnly,
    });
    expect(v2.sourceRefs).toEqual(explicitOnly);
    expect(memoryDetail(world, v2.entryId).sourceRefs).toEqual(explicitOnly);
    expect(JSON.parse(rawRow(world, v2.entryId).source_refs_json)).toEqual(explicitOnly);

    // Plain new memory (no supersedes, no sourceRefs) keeps the historical [] semantics.
    const plain = writeDirect(world, { title: "普通新记忆", body: "没有来源的普通新记忆。" });
    expect(plain.sourceRefs).toEqual([]);
    expect(JSON.parse(rawRow(world, plain.entryId).source_refs_json)).toEqual([]);

    // Route forwards only array sourceRefs: a non-array value is ignored → plain new stays [].
    const badShape = await postMemoriesRoute(world, {
      scopeKind: "project",
      scopeId: SCOPE_ID,
      kind: "fact",
      title: "非数组来源被忽略",
      body: "路由只透传数组类型的 sourceRefs。",
      sourceRefs: "corpus_segment:9001",
    });
    expect(badShape.status).toBe(201);
    expect(badShape.data.entry.sourceRefs).toEqual([]);

    // Route forwards [] → plain new still [].
    const emptyExplicit = await postMemoriesRoute(world, {
      scopeKind: "project",
      scopeId: SCOPE_ID,
      kind: "fact",
      title: "空来源数组",
      body: "显式空来源在普通新建中仍是空数组。",
      sourceRefs: [],
    });
    expect(emptyExplicit.status).toBe(201);
    expect(emptyExplicit.data.entry.sourceRefs).toEqual([]);
  });
});
