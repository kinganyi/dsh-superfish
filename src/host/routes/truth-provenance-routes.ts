import { StudyInputError, requireStudy, type TruthProvenanceStore } from "../../storage/truth-provenance-store.ts";
import type { VaultStudyStore } from "../../storage/vault-study-store.ts";

export const TRUTH_PROVENANCE_PREFIX = "/superfish/api/v3/truth";
export type TruthRequest = { method: string; path: string; body?: unknown; isOwner: boolean };
export type TruthResponse = {
  status: number;
  body: { ok: boolean; data: unknown; error: { code: string; message: string; matchedTombstoneId?: string } | null };
};
type Dependencies = { truth: TruthProvenanceStore; vault: VaultStudyStore };
type WriteResult = { ok: true } | { ok: false; code: string; matchedTombstoneId?: string };

const CONFLICTS = new Set(["VERSION_CONFLICT", "FORGOTTEN_CONTENT_REVIVED", "PROVENANCE_CYCLE", "NODE_ALREADY_EXISTS",
  "NOTE_ALREADY_EXISTS", "ENTITY_ALREADY_EXISTS"]);
function fail(code: string, matchedTombstoneId?: string): TruthResponse {
  const status = code === "OWNER_REQUIRED" ? 403 : code === "INTERNAL_ERROR" ? 500 : code.endsWith("NOT_FOUND") ? 404
    : CONFLICTS.has(code) ? 409 : 400;
  const message = status === 500 ? "暂时无法处理，请稍后再试" : status === 403 ? "需要所有者授权后才能操作"
    : status === 404 ? "找不到这条记录" : code === "FORGOTTEN_CONTENT_REVIVED" ? "这段内容已被要求忘记"
    : code === "PROVENANCE_CYCLE" ? "来源不能形成循环" : code === "EVIDENCE_REQUIRED" ? "请提供可查的证据来源"
    : status === 409 ? "记录已存在或已更新，请刷新后再试" : "请检查填写的内容";
  return { status, body: { ok: false, data: null, error: { code, message, ...(matchedTombstoneId ? { matchedTombstoneId } : {}) } } };
}
function success(data: unknown): TruthResponse { return { status: 200, body: { ok: true, data, error: null } }; }
function written(result: WriteResult) {
  if (!result.ok) return fail(result.code, result.matchedTombstoneId);
  const { ok: _ok, ...data } = result;
  return success(data);
}
function integer(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  requireStudy(/^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)));
  return Number(raw);
}
function flag(query: URLSearchParams, name: string) {
  const raw = query.get(name);
  requireStudy(raw === null || ["0", "1", "true", "false"].includes(raw));
  return raw === null ? undefined : raw === "1" || raw === "true";
}
function decodeSegment(part: string) {
  try { return decodeURIComponent(part); } catch { throw new StudyInputError("INVALID_INPUT"); }
}

/** Authentication and read-scope filtering are supplied by the mounting host, never by fields inside body. */
export function createTruthProvenanceRouter({ truth, vault }: Dependencies) {
  return (req: TruthRequest): TruthResponse => {
    try {
      const q = req.path.indexOf("?");
      const path = (q < 0 ? req.path : req.path.slice(0, q)).replace(/\/+$/, "");
      if (path !== TRUTH_PROVENANCE_PREFIX && !path.startsWith(TRUTH_PROVENANCE_PREFIX + "/")) return fail("ROUTE_NOT_FOUND");
      const method = req.method.toUpperCase();
      const owner = req.isOwner === true;
      if (method === "POST" && !owner) return fail("OWNER_REQUIRED");
      const parts = path.slice(TRUTH_PROVENANCE_PREFIX.length + 1).split("/").map(decodeSegment);
      const [resource, id, action] = parts;
      if (resource === "tombstones" && !owner) return fail("OWNER_REQUIRED");
      if (parts.length > 3 || parts.some(part => !part.trim())) return fail("ROUTE_NOT_FOUND");
      const query = new URLSearchParams(q < 0 ? "" : req.path.slice(q + 1));
      if (method === "GET") {
        const visible = <T extends { status: string; taintedByUpstream: boolean }>(node: T) => {
          if (owner || (node.status === "active" && !node.taintedByUpstream)) return node;
          return { ...node, content: null, sourceRef: null, contentSha256: null, normalizedSha256: null, simhash: null };
        };
        if (resource === "tombstones" && !id) return success(truth.listTombstones());
        if (resource === "nodes") {
          if (!id) {
            const filters = { status: query.get("status") ?? undefined, nodeKind: query.get("nodeKind") ?? undefined,
              limit: integer(query, "limit") } as Parameters<typeof truth.listNodes>[0];
            return success(truth.listNodes(filters).map(visible));
          }
          if (!action) {
            const node = truth.getNode(id, { checkUpstream: flag(query, "checkUpstream") });
            return node ? success(visible(node)) : fail("NODE_NOT_FOUND");
          }
          if (action === "chain" || action === "provenance") {
            const chain = truth.getProvenanceChain(id, integer(query, "maxDepth"));
            return chain ? success({ ...chain, node: visible(chain.node) }) : fail("NODE_NOT_FOUND");
          }
        }
        if (resource === "notes") {
          if (!id) return success(vault.searchNotes({ query: query.get("query") ?? query.get("q") ?? "",
            folder: query.get("folder") ?? undefined, tag: query.get("tag") ?? undefined,
            includeArchived: flag(query, "includeArchived"), limit: integer(query, "limit"), offset: integer(query, "offset") }));
          if (action === "links") return success(vault.listSourceLinks(id));
          if (!action) {
            const version = integer(query, "version");
            const note = vault.getNote(id, version);
            return note ? success(note) : fail(version === undefined ? "NOTE_NOT_FOUND" : "VERSION_NOT_FOUND");
          }
        }
        if (resource === "entities" && id && action === "neighbors") return success(vault.getNeighbors(id));
        return fail("ROUTE_NOT_FOUND");
      }
      if (method !== "POST") return fail("ROUTE_NOT_FOUND");
      const raw = req.body === undefined ? {} : req.body;
      requireStudy(raw !== null && typeof raw === "object" && !Array.isArray(raw));
      // Stores validate values and enums, including calls made without this HTTP adapter.
      const body = raw as Record<string, unknown>;
      if (resource === "nodes") {
        if (!id || (id === "publish" && !action)) return written(truth.publishNode(raw as Parameters<typeof truth.publishNode>[0]));
        if (id === "derive" && !action) return written(truth.deriveChild(raw as Parameters<typeof truth.deriveChild>[0]));
        if (action === "revise") return written(truth.reviseNode(id, raw as Parameters<typeof truth.reviseNode>[1]));
        if (action === "forget") return written(truth.forgetNode(id, raw as Parameters<typeof truth.forgetNode>[1]));
      }
      if (resource === "edges" && !id) return written(truth.linkEdge(body.parentNodeId as string, body.childNodeId as string,
        body.relation as Parameters<typeof truth.linkEdge>[2]));
      if (resource === "tombstones" && id && action === "lift") return written(truth.liftTombstone(id, raw as Parameters<typeof truth.liftTombstone>[1]));
      if (resource === "notes") {
        if (!id) return written(vault.createNote(raw as Parameters<typeof vault.createNote>[0]));
        if (action === "update") return written(vault.updateNote(id, raw as Parameters<typeof vault.updateNote>[1]));
        if (action === "restore") return written(vault.restoreVersion(id, body.targetVersion as number, body.actor as string));
        if (action === "archive") return written(vault.archiveNote(id));
        if (action === "links") return written(vault.attachSourceLink({ ...body, noteId: id } as Parameters<typeof vault.attachSourceLink>[0]));
      }
      if (resource === "entities" && !id) return written(vault.upsertEntity(raw as Parameters<typeof vault.upsertEntity>[0]));
      if (resource === "relations" && !id) return written(vault.upsertRelation(raw as Parameters<typeof vault.upsertRelation>[0]));
      if (resource === "relations" && id && action === "retract") return written(vault.retractRelation(id));
      return fail("ROUTE_NOT_FOUND");
    } catch (error) {
      return error instanceof StudyInputError ? fail(error.code) : fail("INTERNAL_ERROR");
    }
  };
}
