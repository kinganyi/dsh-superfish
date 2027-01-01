import type {
  KnowledgeApiClient,
  N1DocumentBase,
  N1KnowledgeFilter,
  N1KnowledgeEntry,
  N1CorpusExcerpt, N1CorpusQuery, N1CorpusResource, N1CorpusSegmentRef, N1CorpusWindow,
  N1GraphEdge,
  N1GraphNode,
  N1KnowledgeGraphPayload,
  N1ReaderItem,
} from "../../shared/stage-n1-contracts.ts";
import type { MemoryEntryView, VaultDocSummaryView } from '../../domain/vault-push.ts';
import { VaultFullService } from './vault-full-service.ts';
import { CorpusExplorerService } from './corpus-explorer-service.ts';
import { N1KnowledgeError, conflict, unwrap } from './knowledge-common.ts';
export { N1KnowledgeError } from './knowledge-common.ts';
import { readCorpusTextSafe } from "../../domain/redact.ts";
import { extractVaultBodyText, toLfText } from "../../domain/vault-edit.ts";
import { truncateCodePoints } from "../../domain/text-codepoint.ts";
import type { DomainResult } from "../../domain/types.ts";
import { buildMatchPlan, isCjkChar, passesCoverageFilter } from '../../domain/search-provenance.ts';
import { dirname, join } from 'node:path';
import { openSqlite, type SqlDatabase } from '../../storage/sqlite-engine.ts';
import { escapeLikePattern } from '../../storage/store-helpers.ts';
import { databaseFile, knowledgeTree } from './knowledge-tree.ts';
import {
  clampGraphMaxPerSide,
  normalizeGraphDepth,
  type GraphQueryParams,
  type KnowledgeGraphEdgeV3,
  type KnowledgeGraphNodeV3,
  type N1KnowledgeGraphPayloadV3,
} from '../../shared/knowledge-graph-v3-contract.ts';

type ReaderSide = "knowledge" | "memory";
type ServiceAttribution = {
  readonly actorKind?: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly attribution?: Record<string, unknown>;
};

/** 两跳出处结构化条目（R-12）：前端逐条渲染；原有 title/body 字段仍保留兼容旧调用方。 */
export interface N1ProvenanceItem {
  readonly rel: string;
  readonly relLabel: string;
  readonly title: string;
  readonly excerpt: string;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safe(value: unknown, max = 120): string {
  const text = readCorpusTextSafe(String(value ?? "")).replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** 正文配图图注长度上限（UTF-16 码元预算，码点安全截断，结果长度绝不超过该上限）。 */
export const N1_FIGURE_CAPTION_MAX = 120;

function figureAssetFromFrontmatter(frontmatter: Record<string, unknown> | undefined): "artworkV1" | "artworkV2" | undefined {
  const raw = frontmatter?.figureAsset ?? frontmatter?.figure_asset;
  return raw === "artworkV1" || raw === "artworkV2" ? raw : undefined;
}

function figureCaptionFromFrontmatter(frontmatter: Record<string, unknown> | undefined): string | undefined {
  const raw = frontmatter?.figureCaption ?? frontmatter?.figure_caption;
  if (typeof raw !== "string") return undefined;
  const normalized = readCorpusTextSafe(raw).replace(/\s+/g, " ").trim();
  return normalized ? truncateCodePoints(normalized, N1_FIGURE_CAPTION_MAX) : undefined;
}

function decodeId(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new N1KnowledgeError("INVALID_READER_ID", "条目标识无法解析", 400);
  }
}

function splitReaderId(raw: string): { prefix: string; id: string } {
  const decoded = decodeId(raw);
  const idx = decoded.indexOf(":");
  if (idx <= 0 || idx === decoded.length - 1) throw new N1KnowledgeError("INVALID_READER_ID", "条目标识格式不正确", 400);
  return { prefix: decoded.slice(0, idx), id: decoded.slice(idx + 1) };
}

function stripYamlFrontmatter(md: string): string {
  return (md || '').replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
}

/** 列表摘要：必须先去 YAML 头并全文脱敏，再按码点安全截断到 240 码元。 */
function listPreviewText(raw: string): string {
  return truncateCodePoints(readCorpusTextSafe(stripYamlFrontmatter(String(raw ?? '')).trim()), 240);
}

function cleanPreviewText(raw: string, title = ''): string {
  let text = stripYamlFrontmatter(raw || '').replace(/\r?\n/g, ' ');
  text = text
    .replace(/(?:^|\s+)#{1,6}\s+/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (title && text.startsWith(title + ' ')) text = text.slice(title.length + 1).trim();
  return text;
}

function directoryOf(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : "根目录";
}

function folderPathSet(relPaths: readonly string[]): string[] {
  const paths = new Set<string>();
  for (const relPath of relPaths) {
    const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) paths.add(parts.slice(0, i).join("/"));
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string").map((value) => value.trim()).filter(Boolean);
}

function parseSourceRef(raw: unknown): { kind: string; id: string } | null {
  if (typeof raw === "string") {
    const idx = raw.indexOf(":");
    return idx > 0 ? { kind: raw.slice(0, idx), id: raw.slice(idx + 1) } : null;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const kind = clean(rec.kind ?? rec.type);
    const id = clean(rec.id ?? rec.ref ?? rec.value);
    return kind && id ? { kind, id } : null;
  }
  return null;
}

function kindLabel(kind: string): string {
  const labels: Record<string, string> = {
    fact: "事实",
    rule: "规则",
    lesson: "教训",
    procedure: "流程",
    episode: "经历",
    identity: "身份",
    artifact: "产物",
    preference: "偏好",
  };
  return labels[kind] ?? (kind || "记忆");
}

function parseTagList(raw: unknown): string[] {
  try {
    const value = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/**
 * 多源 BFS：每个连通分量取度数最高的代表节点做种子（同度取 id 字典序最小），
 * 从所有种子同时出发做 BFS。孤立节点自成种子 → distance 0 → layer 1。
 * 返回 id → 0-based hop（真实最短跳数，不截断到 3）。
 */
export function multiSourceBfsDistances(
  ids: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const idSet = new Set(ids);
  const seen = new Set<string>();
  const seeds: string[] = [];
  for (const start of ids) {
    if (seen.has(start)) continue;
    const component: string[] = [];
    const stack: string[] = [start];
    seen.add(start);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      component.push(cur);
      for (const next of adjacency.get(cur) ?? []) {
        if (idSet.has(next) && !seen.has(next)) { seen.add(next); stack.push(next); }
      }
    }
    let seed = component[0]!;
    let best = -1;
    for (const id of component) {
      const degree = adjacency.get(id)?.size ?? 0;
      if (degree > best || (degree === best && id < seed)) { best = degree; seed = id; }
    }
    seeds.push(seed);
  }
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (!distance.has(seed)) { distance.set(seed, 0); queue.push(seed); }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const nextDistance = distance.get(cur)! + 1;
    for (const next of adjacency.get(cur) ?? []) {
      if (idSet.has(next) && !distance.has(next)) { distance.set(next, nextDistance); queue.push(next); }
    }
  }
  return distance;
}

/** 单源 BFS（聚焦子图）：从 focus 出发，只返回可达节点的距离。 */
export function bfsDistancesFrom(
  ids: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  seeds: readonly string[],
): Map<string, number> {
  const idSet = new Set(ids);
  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (idSet.has(seed) && !distance.has(seed)) { distance.set(seed, 0); queue.push(seed); }
  }
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    const nextDistance = distance.get(cur)! + 1;
    for (const next of adjacency.get(cur) ?? []) {
      if (idSet.has(next) && !distance.has(next)) { distance.set(next, nextDistance); queue.push(next); }
    }
  }
  return distance;
}

function layerOfDistance(distance: number): 1 | 2 | 3 {
  return Math.min(3, distance + 1) as 1 | 2 | 3;
}

function histogramOf(nodes: readonly KnowledgeGraphNodeV3[]): Record<string, number> {
  const histogram: Record<string, number> = { '1': 0, '2': 0, '3': 0 };
  for (const node of nodes) histogram[String(node.layer)] = (histogram[String(node.layer)] ?? 0) + 1;
  return histogram;
}

function resolveGraphFocus(raw: string, ids: ReadonlySet<string>): string | null {
  if (ids.has(raw)) return raw;
  for (const prefix of ['doc:', 'memory:', 'skill:', 'folder:', 'proposal:']) {
    if (ids.has(prefix + raw)) return prefix + raw;
  }
  return null;
}

export class N1KnowledgeService extends VaultFullService implements KnowledgeApiClient {
  private readonly corpus = new CorpusExplorerService(this.engine, this.controlDb, this.extras);
  getCorpusFacets(input?: N1CorpusQuery) { return this.corpus.getCorpusFacets(input); }
  listCorpusSessions(input?: N1CorpusQuery) { return this.corpus.listCorpusSessions(input); }
  searchCorpus(input: N1CorpusQuery & { q: string }) { return this.corpus.searchCorpus(input); }
  getCorpusTranscript(input: N1CorpusWindow) { return this.corpus.getCorpusTranscript(input); }
  getCorpusSegment(input: N1CorpusSegmentRef) { return this.corpus.getCorpusSegment(input); }
  excerptCorpusToMemory(input: N1CorpusExcerpt) { return this.corpus.excerptCorpusToMemory(input); }
  proposeCorpusResource(input: N1CorpusResource) { return this.corpus.proposeCorpusResource(input); }

  private listDocs(query?: string, limit = 500) {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(2000, Math.floor(limit))) : 500;
    return unwrap(this.engine.listVaultDocs({ limit: safeLimit, ...(query?.trim() ? { query: query.trim() } : {}) }));
  }

  private listMemories() {
    // Storage caps a single listMemories query at 200; request that maximum explicitly.
    return unwrap(this.engine.listMemories({ limit: 200 }));
  }

  private listFunctions() {
    return unwrap(this.engine.listFunctions());
  }

  private graphRaw(maxNodesPerSide = 500) {
    return unwrap(this.engine.getDualBrainGraph({ humanDepth: "all", aiDepth: "all", maxNodesPerSide }));
  }

  /** 只读打开同目录 memory.sqlite 的原始关系表（vault_link / mem_links）与全部 active 记忆。 */
  private readMemoryGraphSnapshot(): {
    vaultLinks: Array<{ id: string; from: string; to: string }>;
    memLinks: Array<{ id: string; from: string; to: string; rel: string; weight: number }>;
    memories: Array<{ entryId: string; scopeKind: string; scopeId: string; kind: string; title: string; bodyHead: string; tags: string[] }>;
  } | null {
    const file = databaseFile(this.controlDb);
    if (!file) return null;
    let db: SqlDatabase | undefined;
    try {
      db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
      const vaultLinks = (db.prepare(`SELECT l.link_id AS link_id, l.doc_id AS doc_id, l.resolved_doc_id AS to_id
          FROM vault_link l JOIN vault_doc d ON d.doc_id = l.doc_id
          JOIN vault_version v ON v.version_id = l.version_id AND v.version = d.current_version
          WHERE l.resolution = 'resolved' AND l.resolved_doc_id IS NOT NULL`).all() as Array<Record<string, unknown>>)
        .map((row) => ({ id: String(row.link_id), from: String(row.doc_id), to: String(row.to_id) }));
      const memLinks = (db.prepare('SELECT link_id, from_entry_id, to_entry_id, rel, weight FROM mem_links').all() as Array<Record<string, unknown>>)
        .map((row) => ({ id: String(row.link_id), from: String(row.from_entry_id), to: String(row.to_entry_id), rel: String(row.rel ?? ''), weight: Number(row.weight ?? 1) }));
      const memories = (db.prepare(`SELECT entry_id, scope_kind, scope_id, kind, title, substr(body, 1, 400) AS body_head, tags_json, updated_at
          FROM mem_entries WHERE status = 'active' ORDER BY updated_at DESC, entry_id`).all() as Array<Record<string, unknown>>)
        .map((row) => ({ entryId: String(row.entry_id), scopeKind: String(row.scope_kind), scopeId: String(row.scope_id), kind: String(row.kind),
          title: String(row.title ?? ''), bodyHead: String(row.body_head ?? ''), tags: parseTagList(row.tags_json) }));
      return { vaultLinks, memLinks, memories };
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* best effort */ }
    }
  }

  private graphFolderNodes(docs: readonly { readonly relPath: string; readonly title: string; readonly docId: string }[]): KnowledgeGraphNodeV3[] {
    const paths = folderPathSet(docs.map((doc) => doc.relPath));
    return paths.map((path) => {
      const title = path.split("/").at(-1) ?? path;
      const firstDoc = docs.find((doc) => directoryOf(doc.relPath) === path || doc.relPath.replace(/\\/g, "/").startsWith(`${path}/`));
      return {
        id: `folder:${path}`,
        side: "knowledge",
        kind: "folder",
        title: safe(title, 120),
        subtitle: safe(path, 120),
        preview: safe(path),
        layer: 1,
        distance: 0,
        degree: 0,
        group: path.split("/")[0] ?? path,
        weight: 0,
        clusterKey: path.split("/")[0] ?? path,
        pendingCheck: false,
        tags: [],
        readerRef: firstDoc ? `doc:${firstDoc.docId}` : `folder:${path}`,
        meta: { tags: [], path, relCount: 0 },
      } satisfies KnowledgeGraphNodeV3;
    });
  }

  async getKnowledgeGraphV3(query: GraphQueryParams = {}): Promise<N1KnowledgeGraphPayloadV3> {
    const kDepth = normalizeGraphDepth(query.kDepth, "all");
    const mDepth = normalizeGraphDepth(query.mDepth, "all");
    const kFocus = clean(query.kFocus) || null;
    const mFocus = clean(query.mFocus) || null;
    const maxPerSide = clampGraphMaxPerSide(query.maxPerSide);

    const docs = this.listDocs();
    const memories = this.listMemories();
    const functions = this.listFunctions();
    const proposals = this.listPendingAdmissionProposals();
    const raw = this.graphRaw(500);
    const snapshot = this.readMemoryGraphSnapshot();

    const rawDocById = new Map(raw.human.nodes.map((node) => [node.id, node] as const));
    const rawAiById = new Map(raw.ai.nodes.map((node) => [node.id, node] as const));
    const functionIds = new Set(functions.map((fn) => fn.functionId));

    // ── 节点全集（不受 depth / maxPerSide 影响；后面统一做多源 BFS 与截断）──
    const docNodes: KnowledgeGraphNodeV3[] = [];
    for (const doc of docs) {
      const meta = rawDocById.get(doc.docId);
      const detail = unwrap(this.engine.getVaultDocDetail(doc.docId));
      const clusterKey = meta?.groupKey || doc.category || directoryOf(doc.relPath);
      const docTags = [...new Set([...asStringArray(doc.tags), ...asStringArray(meta?.meta.tags)])];
      docNodes.push({
        id: `doc:${doc.docId}`,
        side: "knowledge",
        kind: "doc",
        title: safe(doc.title, 120),
        subtitle: safe(doc.category || doc.relPath, 120),
        preview: safe(cleanPreviewText(detail.body || doc.analysisSummary || doc.title, doc.title)),
        layer: 1,
        distance: 0,
        degree: 0,
        group: clusterKey,
        weight: 0,
        clusterKey,
        pendingCheck: false,
        tags: docTags,
        readerRef: `doc:${doc.docId}`,
        meta: { tags: docTags, path: doc.relPath, relCount: 0 },
      });
    }
    const folderNodes = this.graphFolderNodes(docs);

    const memoryNodes: KnowledgeGraphNodeV3[] = [];
    for (const memory of memories) {
      const meta = rawAiById.get(memory.entryId);
      const status = clean(meta?.meta.status).toLowerCase();
      const pending = ["pending", "pending_check", "pending_review", "proposed", "review"].includes(status)
        || ["pending", "proposed", "review"].includes(memory.status);
      const clusterKey = meta?.groupKey || `${memory.scopeKind}:${memory.scopeId}`;
      const memoryTags = [...new Set([...asStringArray(memory.tags), kindLabel(memory.kind)])];
      memoryNodes.push({
        id: `memory:${memory.entryId}`,
        side: "memory",
        kind: "memory",
        title: safe(memory.title, 120),
        subtitle: safe(`${kindLabel(memory.kind)} · ${memory.scopeDisplayName}`, 120),
        preview: safe(memory.body),
        layer: 1,
        distance: 0,
        degree: 0,
        group: clusterKey,
        weight: 0,
        clusterKey,
        pendingCheck: pending,
        tags: memoryTags,
        readerRef: `mem:${memory.entryId}`,
        sourceRefs: (memory.sourceRefs ?? [])
          .map((r: unknown) => parseSourceRef(r))
          .filter((r: { kind: string; id: string } | null): r is { kind: string; id: string } => r !== null)
          .map((r: { kind: string; id: string }) => (r.kind === 'vault_doc' || r.kind === 'doc') ? `doc:${r.id}` : `${r.kind}:${r.id}`),
        meta: {
          tags: memoryTags,
          relCount: 0,
          sourceRefs: (memory.sourceRefs ?? [])
            .map((r: unknown) => parseSourceRef(r))
            .filter((r: { kind: string; id: string } | null): r is { kind: string; id: string } => r !== null)
            .map((r: { kind: string; id: string }) => (r.kind === 'vault_doc' || r.kind === 'doc') ? `doc:${r.id}` : `${r.kind}:${r.id}`),
        },
      });
    }

    // listMemories 单次上限 200：从同目录 memory.sqlite 只读补齐其余 active 记忆（只补缺，不改写）。
    const knownMemoryIds = new Set(memories.map((memory) => memory.entryId));
    for (const row of snapshot?.memories ?? []) {
      if (knownMemoryIds.has(row.entryId)) continue;
      const clusterKey = `${row.scopeKind}:${row.scopeId}`;
      const rowTags = [...new Set([...row.tags, kindLabel(row.kind)])];
      memoryNodes.push({
        id: `memory:${row.entryId}`,
        side: "memory",
        kind: "memory",
        title: safe(row.title, 120),
        subtitle: safe(`${kindLabel(row.kind)} · ${row.scopeKind}`, 120),
        preview: safe(cleanPreviewText(row.bodyHead, row.title)),
        layer: 1,
        distance: 0,
        degree: 0,
        group: clusterKey,
        weight: 0,
        clusterKey,
        pendingCheck: false,
        tags: rowTags,
        readerRef: `mem:${row.entryId}`,
        meta: { tags: rowTags, relCount: 0 },
      });
    }

    for (const proposal of proposals) {
      memoryNodes.push({
        id: `proposal:${proposal.proposalId}`,
        side: "memory",
        kind: "memory",
        title: safe(proposal.title, 120),
        subtitle: "摘录 · 待核对",
        preview: cleanPreviewText(proposal.body, proposal.title),
        layer: 1,
        distance: 0,
        degree: 0,
        group: proposal.scopeId || "admission:pending",
        weight: 0,
        clusterKey: proposal.scopeId || "admission:pending",
        pendingCheck: true,
        tags: ["待核对", ...(proposal.tags ?? [])],
        readerRef: `adm:${proposal.proposalId}`,
        meta: { tags: ["待核对", ...(proposal.tags ?? [])], relCount: 0 },
      });
    }

    for (const skill of functions) {
      const meta = rawAiById.get(skill.functionId);
      const clusterKey = meta?.groupKey || skill.slug || "职能";
      memoryNodes.push({
        id: `skill:${skill.functionId}`,
        side: "memory",
        kind: "skill",
        title: safe(skill.name, 120),
        subtitle: safe(`${skill.level} · ${skill.status}`, 120),
        preview: safe(skill.summary),
        layer: 1,
        distance: 0,
        degree: 0,
        group: clusterKey,
        weight: 0,
        clusterKey,
        pendingCheck: false,
        tags: [skill.level, skill.status],
        readerRef: `skill:${skill.functionId}`,
        meta: { tags: [skill.level, skill.status], relCount: 0 },
      });
    }

    // ── 真实关系边：优先原始链接表（全量），再用 store 已返回的 links 补齐 function 关系 ──
    const knowledgeNodeIds = new Set<string>([...docNodes.map((node) => node.id), ...folderNodes.map((node) => node.id)]);
    const memoryNodeIds = new Set<string>(memoryNodes.map((node) => node.id));
    const knowledgeEdges: KnowledgeGraphEdgeV3[] = [];
    const memoryEdges: KnowledgeGraphEdgeV3[] = [];
    const seenKnowledgePair = new Set<string>();
    const seenMemoryKey = new Set<string>();

    const addKnowledgeEdge = (edge: KnowledgeGraphEdgeV3): void => {
      if (edge.from === edge.to || !knowledgeNodeIds.has(edge.from) || !knowledgeNodeIds.has(edge.to)) return;
      const key = `${edge.from}\0${edge.to}`;
      if (seenKnowledgePair.has(key)) return;
      seenKnowledgePair.add(key);
      knowledgeEdges.push(edge);
    };
    for (const link of snapshot?.vaultLinks ?? []) {
      addKnowledgeEdge({ id: `knowledge:${link.id}`, side: "knowledge", from: `doc:${link.from}`, to: `doc:${link.to}`, rel: "wikilink", weight: 1, dashed: false });
    }
    for (const edge of raw.human.edges) {
      addKnowledgeEdge({ id: `knowledge:${edge.id}`, side: "knowledge", from: `doc:${edge.from}`, to: `doc:${edge.to}`,
        rel: edge.rel || "wikilink", weight: edge.weight ?? 1, dashed: edge.dashed ?? false });
    }

    const addMemoryEdge = (edge: KnowledgeGraphEdgeV3): void => {
      if (edge.from === edge.to || !memoryNodeIds.has(edge.from) || !memoryNodeIds.has(edge.to)) return;
      const key = `${edge.from}\0${edge.to}\0${edge.rel ?? ""}`;
      if (seenMemoryKey.has(key)) return;
      seenMemoryKey.add(key);
      memoryEdges.push(edge);
    };
    for (const link of snapshot?.memLinks ?? []) {
      addMemoryEdge({ id: `memory:${link.id}`, side: "memory", from: `memory:${link.from}`, to: `memory:${link.to}`,
        rel: link.rel || "related", weight: Number.isFinite(link.weight) ? link.weight : 1, dashed: false });
    }
    for (const edge of raw.ai.edges) {
      const from = functionIds.has(edge.from) ? `skill:${edge.from}` : `memory:${edge.from}`;
      const to = functionIds.has(edge.to) ? `skill:${edge.to}` : `memory:${edge.to}`;
      addMemoryEdge({ id: `memory:${edge.id}`, side: "memory", from, to, rel: edge.rel || "related",
        weight: edge.weight ?? 1, dashed: edge.dashed ?? false });
    }

    const adjacencyOf = (edges: readonly KnowledgeGraphEdgeV3[]): Map<string, Set<string>> => {
      const adjacency = new Map<string, Set<string>>();
      for (const edge of edges) {
        if (!adjacency.has(edge.from)) adjacency.set(edge.from, new Set());
        if (!adjacency.has(edge.to)) adjacency.set(edge.to, new Set());
        adjacency.get(edge.from)!.add(edge.to);
        adjacency.get(edge.to)!.add(edge.from);
      }
      return adjacency;
    };
    const knowledgeAdj = adjacencyOf(knowledgeEdges);
    const memoryAdj = adjacencyOf(memoryEdges);

    // ── 多源 BFS 层深（无 focus：每个连通分量取度数最高的代表做种子；有 focus：单源 BFS）──
    const docIds = docNodes.map((node) => node.id);
    let knowledgeDistance: Map<string, number>;
    if (kFocus) {
      const focus = resolveGraphFocus(kFocus, knowledgeNodeIds);
      if (focus && focus.startsWith("folder:")) {
        const focusPath = focus.slice("folder:".length);
        const seeds = docs.filter((doc) => doc.relPath.replace(/\\/g, "/").startsWith(`${focusPath}/`)).map((doc) => `doc:${doc.docId}`);
        knowledgeDistance = bfsDistancesFrom(docIds, knowledgeAdj, seeds);
        knowledgeDistance.set(focus, 0);
      } else if (focus) {
        knowledgeDistance = bfsDistancesFrom(docIds, knowledgeAdj, [focus]);
      } else {
        knowledgeDistance = multiSourceBfsDistances(docIds, knowledgeAdj);
      }
    } else {
      knowledgeDistance = multiSourceBfsDistances(docIds, knowledgeAdj);
    }

    const memoryIds = memoryNodes.map((node) => node.id);
    const memoryFocus = mFocus ? resolveGraphFocus(mFocus, memoryNodeIds) : null;
    const memoryDistance = memoryFocus
      ? bfsDistancesFrom(memoryIds, memoryAdj, [memoryFocus])
      : multiSourceBfsDistances(memoryIds, memoryAdj);

    const reachedDocs = docNodes.filter((node) => knowledgeDistance.has(node.id));
    for (const node of reachedDocs) {
      const distance = knowledgeDistance.get(node.id)!;
      node.distance = distance;
      node.layer = layerOfDistance(distance);
      node.degree = knowledgeAdj.get(node.id)?.size ?? 0;
      node.weight = node.degree;
      if (node.meta) node.meta.relCount = node.degree;
    }
    const reachedFolders: KnowledgeGraphNodeV3[] = [];
    for (const folder of folderNodes) {
      const path = folder.id.slice("folder:".length);
      const children = reachedDocs.filter((doc) => (doc.meta?.path ?? "").replace(/\\/g, "/").startsWith(`${path}/`));
      if (!children.length) {
        if (kFocus && (kFocus === folder.id || `folder:${kFocus}` === folder.id)) {
          folder.distance = 0; folder.layer = 1; reachedFolders.push(folder);
        }
        continue;
      }
      folder.distance = Math.min(...children.map((doc) => doc.distance));
      folder.layer = Math.min(...children.map((doc) => doc.layer)) as 1 | 2 | 3;
      folder.degree = children.length;
      folder.weight = children.length;
      if (folder.meta) folder.meta.relCount = children.length;
      reachedFolders.push(folder);
    }

    const reachedMemory = memoryNodes.filter((node) => memoryDistance.has(node.id));
    for (const node of reachedMemory) {
      const distance = memoryDistance.get(node.id)!;
      node.distance = distance;
      node.layer = layerOfDistance(distance);
      node.degree = memoryAdj.get(node.id)?.size ?? 0;
      node.weight = node.degree;
      if (node.meta) node.meta.relCount = node.degree;
    }

    // ── layer <= depth 累积过滤（两侧独立）──
    const byLayerThenDegree = (a: KnowledgeGraphNodeV3, b: KnowledgeGraphNodeV3): number =>
      a.layer - b.layer || b.degree - a.degree || a.id.localeCompare(b.id);
    let shownKnowledge = [...reachedDocs, ...reachedFolders]
      .filter((node) => kDepth === "all" || node.layer <= kDepth)
      .sort(byLayerThenDegree);
    let shownMemory = reachedMemory
      .filter((node) => mDepth === "all" || node.layer <= mDepth)
      .sort(byLayerThenDegree);

    const truncatedKnowledge = shownKnowledge.length > maxPerSide;
    const truncatedMemory = shownMemory.length > maxPerSide;
    if (truncatedKnowledge) shownKnowledge = shownKnowledge.slice(0, maxPerSide);
    if (truncatedMemory) shownMemory = shownMemory.slice(0, maxPerSide);

    const finalKnowledgeIds = new Set(shownKnowledge.map((node) => node.id));
    const finalMemoryIds = new Set(shownMemory.map((node) => node.id));
    const outKnowledgeEdges = knowledgeEdges.filter((edge) => finalKnowledgeIds.has(edge.from) && finalKnowledgeIds.has(edge.to));
    const outMemoryEdges = memoryEdges.filter((edge) => finalMemoryIds.has(edge.from) && finalMemoryIds.has(edge.to));

    // 目录 → 子文档的层级边（显示用，不参与 BFS 层深）。
    for (const folder of shownKnowledge) {
      if (folder.kind !== "folder") continue;
      const path = folder.id.slice("folder:".length);
      for (const doc of docs) {
        const docId = `doc:${doc.docId}`;
        if (finalKnowledgeIds.has(docId) && doc.relPath.replace(/\\/g, "/").startsWith(`${path}/`)) {
          outKnowledgeEdges.push({ id: `folder:${path}:${doc.docId}`, side: "knowledge", from: folder.id, to: docId, rel: "contains", weight: 0.5, dashed: true });
        }
      }
    }

    return {
      knowledgeCount: { docs: raw.stats.humanTotalDocs || docs.length, links: raw.stats.humanTotalLinks || knowledgeEdges.length },
      memoryCount: { memories: raw.stats.aiTotalMemories || memories.length, skills: raw.stats.aiTotalFunctions || functions.length },
      nodes: [...shownKnowledge, ...shownMemory],
      edges: [...outKnowledgeEdges, ...outMemoryEdges],
      meta: {
        truncated: truncatedKnowledge || truncatedMemory,
        totalKnowledgeNodes: docNodes.length + folderNodes.length,
        totalMemoryNodes: memoryNodes.length,
        shownKnowledge: shownKnowledge.length,
        shownMemory: shownMemory.length,
        layerHistogram: histogramOf([...shownKnowledge, ...shownMemory]),
        knowledgeLayerHistogram: histogramOf(shownKnowledge),
        memoryLayerHistogram: histogramOf(shownMemory),
        depth: { knowledge: kDepth, memory: mDepth },
        focus: { knowledge: kFocus, memory: mFocus },
      },
    };
  }

  async getKnowledgeGraph(query: GraphQueryParams = {}): Promise<N1KnowledgeGraphPayload> {
    return this.getKnowledgeGraphV3(query);
  }

  private async folderItem(path: string): Promise<N1ReaderItem> {
    const docs = this.listDocs(undefined, 2000);
    const children = docs.filter((doc) => doc.relPath.replace(/\\/g, "/").startsWith(`${path}/`));
    return {
      id: `folder:${path}`,
      side: "knowledge",
      title: path.split("/").at(-1) ?? path,
      category: "目录",
      versionLabel: "目录",
      directory: path,
      bodyMarkdown: children.map((doc) => `- [${doc.title}](doc:${doc.docId})`).join("\n"),
      relatedIds: children.map((doc) => `doc:${doc.docId}`),
      relatedTitles: children.map((doc) => doc.title),
      tags: [],
      sourceFilePath: null,
      sourceSessionId: null,
      sourceSessionTitle: null,
      provenanceText: "真实知识库目录",
      updatedAt: children.map((doc) => doc.updatedAt).sort().at(-1) ?? new Date(0).toISOString(),
      canEdit: false,
    };
  }

  private async docItem(docId: string, forEdit = false): Promise<N1ReaderItem> {
    const detail = unwrap(this.engine.getVaultDocDetail(docId));
    const relatedIds = [
      ...detail.outgoingLinks.filter((link) => link.resolvedDocId).map((link) => `doc:${link.resolvedDocId}`),
      ...detail.backlinks.map((link) => `doc:${link.fromDocId}`),
    ];
    const relatedTitles = [
      ...detail.outgoingLinks.filter((link) => link.resolvedDocId).map((link) => link.targetRaw),
      ...detail.backlinks.map((link) => link.fromTitle),
    ];
    const sourceSession = (detail.frontmatter.sourceSessionId ?? detail.frontmatter.source_session_id ?? null);
    // The lossless edit draft comes only from the raw disk text (never from the masked reader
    // copy): no trimming, original whitespace kept, LF-normalised for the textarea round trip.
    const editBodyMarkdown = forEdit && detail.presence === "present" && detail.diskChanged !== true
      ? toLfText(extractVaultBodyText(detail.sourceContent ?? detail.body)) : undefined;
    const figureAsset = figureAssetFromFrontmatter(detail.frontmatter);
    const figureCaption = figureCaptionFromFrontmatter(detail.frontmatter);
    return {
      id: `doc:${docId}`,
      side: "knowledge",
      title: safe(detail.title, 120),
      category: safe(detail.category || "文档", 120),
      versionLabel: `v${detail.currentVersion}`,
      directory: directoryOf(detail.relPath),
      bodyMarkdown: readCorpusTextSafe(stripYamlFrontmatter(detail.body).trim()),
      relatedIds: [...new Set(relatedIds)],
      relatedTitles: [...new Set(relatedTitles.map((value) => safe(value, 120)))],
      tags: asStringArray(detail.tags),
      sourceFilePath: detail.relPath,
      sourceSessionId: typeof sourceSession === "string" ? sourceSession : null,
      sourceSessionTitle: null,
      provenanceText: `知识库文件：${detail.relPath}`,
      updatedAt: detail.updatedAt,
      version: detail.currentVersion, sha256: detail.contentSha256, mtimeMs: this.mtime(detail.relPath),
      aiVisible: detail.aiVisible, status: detail.presence,
      ...(editBodyMarkdown !== undefined ? { editBodyMarkdown } : {}),
      ...(figureAsset !== undefined ? { figureAsset } : {}),
      ...(figureCaption !== undefined ? { figureCaption } : {}),
      canEdit: detail.presence !== "missing" && (!forEdit || editBodyMarkdown !== undefined),
    };
  }

  private memoryItem(memoryId: string): N1ReaderItem {
    // 详情只多做一次按 id 取视图；字段投影与列表条目共用同一实现，禁止分叉。
    return this.memorySummaryItem(unwrap(this.engine.getMemoryDetail(memoryId)));
  }

  private skillItem(functionId: string): N1ReaderItem {
    const skill = unwrap(this.engine.getFunctionDetail(functionId));
    return {
      id: `skill:${skill.functionId}`,
      side: "memory",
      title: safe(skill.name, 120),
      category: "职能",
      versionLabel: `v${skill.revision}`,
      directory: "职能",
      bodyMarkdown: readCorpusTextSafe(skill.body || skill.summary),
      relatedIds: [],
      relatedTitles: [],
      tags: [skill.level, skill.status],
      sourceFilePath: null,
      sourceSessionId: null,
      sourceSessionTitle: null,
      provenanceText: `职能状态：${({ draft: '草稿', review: '审核中', published: '已发布', blocked: '已暂停', deprecated: '已停用', retired: '已退役' })[skill.status]}`,
      updatedAt: skill.updatedAt,
      status: skill.status,
      ...(skill.ownerBotId ? { scopeKind: 'bot', scopeId: skill.ownerBotId }
        : skill.originRoleKey ? { scopeKind: 'role', scopeId: skill.originRoleKey } : {}),
      canEdit: false,
    };
  }

  /** 列表轻量条目：只用元数据（vault_doc/vault_version 的短摘要），不读盘、不算哈希、不建版。 */
  private docSummaryItem(doc: VaultDocSummaryView, body: string, sourceSessionId: string | null): N1ReaderItem {
    return {
      id: `doc:${doc.docId}`,
      side: "knowledge",
      title: safe(doc.title || doc.relPath, 120),
      category: safe(doc.category || "文档", 120),
      versionLabel: `v${doc.currentVersion}`,
      directory: directoryOf(doc.relPath),
      bodyMarkdown: listPreviewText(body),
      relatedIds: [],
      relatedTitles: [],
      tags: asStringArray(doc.tags),
      sourceFilePath: doc.relPath,
      sourceSessionId,
      sourceSessionTitle: null,
      provenanceText: `知识库文件：${doc.relPath}`,
      updatedAt: doc.updatedAt,
      version: doc.currentVersion,
      aiVisible: doc.aiVisible,
      status: doc.presence,
      canEdit: doc.presence !== "missing",
    };
  }

  private memorySummaryItem(memory: MemoryEntryView): N1ReaderItem {
    const refs = memory.sourceRefs.map(parseSourceRef).filter((ref): ref is { kind: string; id: string } => ref !== null);
    const relatedIds = refs.map((ref) => `${ref.kind === "vault_doc" || ref.kind === "doc" ? "doc" : ref.kind === "memory" || ref.kind === "mem" ? "mem" : ref.kind}:${ref.id}`);
    return Object.assign(({
      id: `mem:${memory.entryId}`,
      side: "memory",
      title: safe(memory.title, 120),
      category: kindLabel(memory.kind),
      versionLabel: new Map([['active', '现行'], ['superseded', '已被取代'], ['archived', '已归档'],
        ['deprecated', '已停用'], ['rejected', '已拒绝']]).get(memory.status) ?? '待核对',
      directory: memory.scopeDisplayName,
      bodyMarkdown: readCorpusTextSafe(memory.body),
      relatedIds: [...new Set(relatedIds)],
      relatedTitles: [],
      tags: [...new Set([...asStringArray(memory.tags), kindLabel(memory.kind)])],
      sourceFilePath: refs.find((ref) => ref.kind === "vault_doc" || ref.kind === "doc")?.id ?? null,
      sourceSessionId: refs.find((ref) => ref.kind === "session")?.id ?? null,
      sourceSessionTitle: null,
      provenanceText: memory.sourceRefs.length > 0 ? "记录包含真实来源引用" : "暂无来源记录",
      updatedAt: memory.updatedAt,
      aiVisible: memory.aiVisible, status: memory.status, scopeId: memory.scopeId, scopeKind: memory.scopeKind,
      canEdit: false,
    } as N1ReaderItem), this.memoryChainFields(memory));
  }

  /** 记忆链查看（引用/成功/失败/被取代）：原样带出 MemoryEntryView 的真实用量与取代指针。 */
  private memoryChainFields(memory: MemoryEntryView) {
    return {
      accessCount: memory.accessCount,
      utility: memory.utility,
      supersedesEntryId: memory.supersedesEntryId ?? null,
    };
  }

  private entrySummaryItem(entry: N1KnowledgeEntry): N1ReaderItem {
    const isSkill = entry.id.startsWith('skill:');
    const isProposal = entry.id.startsWith('proposal:');
    const isDoc = entry.id.startsWith('doc:');
    return {
      id: entry.id,
      side: isDoc ? 'knowledge' : 'memory',
      title: safe(entry.title, 120),
      category: isDoc ? safe(entry.category, 120) : isSkill ? '职能' : isProposal ? (entry.status === 'rejected' ? '已拒绝记忆' : '待核对记忆') : safe(entry.category, 120),
      versionLabel: isSkill ? entry.status : isProposal ? (entry.status === 'rejected' ? '已拒绝' : '待核对') : '',
      directory: entry.directory,
      bodyMarkdown: '',
      relatedIds: [],
      relatedTitles: [],
      tags: [...entry.tags],
      sourceFilePath: null,
      sourceSessionId: null,
      sourceSessionTitle: null,
      provenanceText: null,
      updatedAt: entry.updatedAt,
      aiVisible: entry.aiVisible,
      status: entry.status,
      ...(entry.scopeKind ? { scopeKind: entry.scopeKind } : {}),
      ...(entry.scopeId ? { scopeId: entry.scopeId } : {}),
      canEdit: false,
    };
  }

  /**
   * 按 docId 分批取文档安全摘要（完整正文，调用方统一用 listPreviewText 全文脱敏后才截断）。
   * 不读磁盘、不算哈希、不触发读时建版；IN 分块 ≤400 个变量。
   */
  private vaultSummaryDetails(docIds: readonly string[]): Map<string, {
    doc: VaultDocSummaryView; body: string; sourceSessionId: string | null;
  }> {
    const out = new Map<string, { doc: VaultDocSummaryView; body: string; sourceSessionId: string | null }>();
    const file = databaseFile(this.controlDb);
    if (!file || docIds.length === 0) return out;
    let db: SqlDatabase | undefined;
    try {
      db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
      const unique = [...new Set(docIds.filter((id) => typeof id === 'string' && id.length > 0))];
      for (let i = 0; i < unique.length; i += 400) {
        const chunk = unique.slice(i, i + 400);
        const marks = chunk.map(() => '?').join(',');
        const rows = db.prepare(`SELECT d.doc_id AS doc_id, d.root_fingerprint AS root_fingerprint, d.rel_path AS rel_path,
            d.title AS title, d.current_version AS current_version, d.presence AS presence, d.ai_visible AS ai_visible,
            d.updated_at AS updated_at, v.body AS body,
            COALESCE(json_extract(v.frontmatter_json, '$.sourceSessionId'), json_extract(v.frontmatter_json, '$.source_session_id')) AS source_session
          FROM vault_doc d JOIN vault_version v ON v.doc_id = d.doc_id AND v.version = d.current_version
          WHERE d.doc_id IN (${marks})`).all(...chunk) as Array<Record<string, unknown>>;
        const tagsByDoc = new Map<string, string[]>();
        try {
          for (const tr of db.prepare(`SELECT doc_id, tag FROM vault_tag WHERE doc_id IN (${marks})`).all(...chunk) as Array<Record<string, unknown>>) {
            const id = String(tr.doc_id);
            const arr = tagsByDoc.get(id) ?? [];
            arr.push(String(tr.tag));
            tagsByDoc.set(id, arr);
          }
        } catch { /* 旧库没有 vault_tag 时按无标签处理 */ }
        const metaByDoc = new Map<string, { category?: string; summary?: string }>();
        try {
          const metaRows = (this.controlDb?.prepare(`SELECT doc_id, category, summary FROM sf_vault_doc_meta WHERE doc_id IN (${marks})`).all(...chunk) ?? []) as Array<Record<string, unknown>>;
          for (const m of metaRows) {
            metaByDoc.set(String(m.doc_id), { category: String(m.category ?? ''), summary: String(m.summary ?? '') });
          }
        } catch { /* 旧控制库无此表 */ }
        for (const row of rows) {
          const id = String(row.doc_id);
          const meta = metaByDoc.get(id);
          const tagList = tagsByDoc.get(id);
          out.set(id, {
            doc: {
              docId: id,
              rootFingerprint: String(row.root_fingerprint ?? ''),
              relPath: String(row.rel_path ?? ''),
              title: String(row.title || row.rel_path || ''),
              currentVersion: Number(row.current_version ?? 0),
              presence: String(row.presence ?? 'unknown'),
              aiVisible: Number(row.ai_visible ?? 1) === 1,
              brokenLinkCount: 0,
              ...(meta?.category ? { category: meta.category } : {}),
              ...(meta?.summary ? { analysisSummary: meta.summary } : {}),
              ...(tagList && tagList.length > 0 ? { tags: tagList } : {}),
              updatedAt: String(row.updated_at ?? ''),
            },
            body: String(row.body ?? ''),
            sourceSessionId: typeof row.source_session === 'string' ? row.source_session : null,
          });
        }
      }
    } catch { /* 旧库无该表时按空摘要处理 */ } finally { try { db?.close(); } catch { /* best effort */ } }
    return out;
  }

  /** 正文全文候选（vault_fts / mem_fts）；返回 null 表示当前环境没有可用的全文索引。 */
  private ftsReaderCandidateIds(query: string): Set<string> | null {
    const file = databaseFile(this.controlDb);
    if (!file) return null;
    const plan = buildMatchPlan(query);
    if (!plan.ok) return null;
    if (plan.empty || !plan.matchExpr) return new Set();
    let db: SqlDatabase | undefined;
    try {
      db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
      const out = new Set<string>();
      const vaultRows = db.prepare('SELECT doc_id, tokens_title, tokens_body FROM vault_fts WHERE vault_fts MATCH ?').all(plan.matchExpr) as Array<Record<string, unknown>>;
      for (const row of vaultRows) {
        const tokens = `${String(row.tokens_title ?? '')} ${String(row.tokens_body ?? '')}`;
        if (!passesCoverageFilter(tokens, plan.coverageTerms, plan.minMatches)) continue;
        out.add(`doc:${String(row.doc_id)}`);
      }
      try {
        const memRows = db.prepare('SELECT entry_id, tokens FROM mem_fts WHERE mem_fts MATCH ?').all(plan.matchExpr) as Array<Record<string, unknown>>;
        for (const row of memRows) {
          if (!passesCoverageFilter(String(row.tokens ?? ''), plan.coverageTerms, plan.minMatches)) continue;
          out.add(`mem:${String(row.entry_id)}`);
        }
      } catch { /* 旧库没有 mem_fts 时只做文档正文候选 */ }
      const trimmed = query.trim();
      if (Array.from(trimmed).length === 1 && isCjkChar(trimmed)) {
        // 单字 CJK 不进双字 FTS 词项：有界参数化 LIKE 兜底，只查当前版本正文。
        const like = `%${escapeLikePattern(trimmed)}%`;
        const likeRows = db.prepare(`SELECT d.doc_id AS doc_id FROM vault_doc d
            JOIN vault_version v ON v.doc_id = d.doc_id AND v.version = d.current_version
           WHERE d.presence <> 'missing' AND v.body LIKE ? ESCAPE '\\'
           ORDER BY d.doc_id LIMIT 500`).all(like) as Array<Record<string, unknown>>;
        for (const row of likeRows) out.add(`doc:${String(row.doc_id)}`);
      }
      return out;
    } catch { return null; } finally { try { db?.close(); } catch { /* best effort */ } }
  }

  /** 目录元数据：优先走 knowledgeTree（真实 SQLite 目录）；旧式领域端口桩缺少目录依赖时退回元数据列表。 */
  private async readerEntries(input: N1KnowledgeFilter): Promise<N1KnowledgeEntry[]> {
    try {
      return (await this.getKnowledgeTree(input)).items;
    } catch (error) {
      if (error instanceof N1KnowledgeError) throw error;
      const out: N1KnowledgeEntry[] = [];
      for (const doc of this.listDocs(undefined, 2000)) out.push({ id: `doc:${doc.docId}`, title: doc.title,
        directory: directoryOf(doc.relPath), tags: [...(doc.tags ?? [])], category: 'vault', status: doc.presence,
        aiVisible: doc.aiVisible, updatedAt: doc.updatedAt });
      for (const memory of this.listMemories()) out.push({ id: `mem:${memory.entryId}`, title: memory.title,
        directory: memory.scopeDisplayName, tags: [...memory.tags], category: 'memory', status: memory.status,
        scopeKind: memory.scopeKind, scopeId: memory.scopeId, aiVisible: memory.aiVisible, updatedAt: memory.updatedAt });
      for (const fn of this.listFunctions()) out.push({ id: `skill:${fn.functionId}`, title: fn.name,
        directory: '职能', tags: [fn.level, fn.status], category: 'function', status: fn.status, updatedAt: fn.updatedAt });
      return out;
    }
  }

  async listReaderItems(input: N1KnowledgeFilter & { side?: ReaderSide; directory?: string } = {}): Promise<N1ReaderItem[]> {
    const query = clean(input.query).toLowerCase();
    const directory = clean(input.directory);
    // 目录/标签/作用域都走元数据目录；query 不交给元数据目录预筛（它只看标题/路径/标签），
    // 改由全文索引候选集在最终过滤时合并，正文里的词才不会被提前筛掉。
    const entries = await this.readerEntries({ ...input, query: undefined });
    const selected = entries.filter(i => (!input.side || (i.id.startsWith('doc:') ? 'knowledge' : 'memory') === input.side));
    const selectedDocIds = selected.filter(i => i.id.startsWith('doc:')).map(i => i.id.slice(4));
    const docMap = new Map((!input.side || input.side === "knowledge") ? this.listDocs(undefined, 2000).map(doc => [doc.docId, doc] as const) : []);
    const detailMap = (!input.side || input.side === "knowledge")
      ? this.vaultSummaryDetails(selectedDocIds)
      : new Map<string, { doc: VaultDocSummaryView; body: string; sourceSessionId: string | null }>();
    const memMap = new Map<string, MemoryEntryView>();
    if (!input.side || input.side === "memory") for (const memory of this.listMemories()) memMap.set(memory.entryId, memory);
    const items: N1ReaderItem[] = [];
    for (const entry of selected) {
      if (entry.id.startsWith('doc:')) {
        const docId = entry.id.slice(4);
        const extra = detailMap.get(docId);
        const doc = extra?.doc ?? docMap.get(docId);
        if (doc) {
          items.push(this.docSummaryItem(doc, extra?.body ?? doc.analysisSummary ?? '', extra?.sourceSessionId ?? null));
        } else items.push(this.entrySummaryItem(entry));
      } else if (entry.id.startsWith('mem:')) {
        const memory = memMap.get(entry.id.slice(4));
        items.push(memory ? this.memorySummaryItem(memory) : this.entrySummaryItem(entry));
      } else if (entry.id.startsWith('skill:')) {
        items.push(this.skillItem(entry.id.slice(6)));
      } else {
        items.push(this.entrySummaryItem(entry));
      }
    }
    if (!input.side || input.side === "knowledge") {
      const docEntries = selected.filter(e => e.id.startsWith('doc:'));
      const folderSet = new Set<string>();
      for (const e of docEntries) {
        const dir = e.directory.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!dir || dir === '根目录') continue;
        const parts = dir.split('/').filter(Boolean);
        for (let i = 1; i <= parts.length; i += 1) folderSet.add(parts.slice(0, i).join('/'));
      }
      for (const folder of [...folderSet].sort((a, b) => a.localeCompare(b))) {
        const children = docEntries.filter(e => e.directory === folder || e.directory.startsWith(`${folder}/`));
        items.push({
          id: `folder:${folder}`, side: 'knowledge', title: safe(folder.split('/').at(-1) ?? folder, 120),
          category: '目录', versionLabel: '目录', directory: folder,
          bodyMarkdown: children.map(e => `- [${safe(e.title, 120)}](doc:${e.id.slice(4)})`).join('\n'),
          relatedIds: children.map(e => e.id), relatedTitles: children.map(e => safe(e.title, 120)),
          tags: [], sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null,
          provenanceText: '真实知识库目录', updatedAt: children.map(e => e.updatedAt).sort().at(-1) ?? new Date(0).toISOString(),
          canEdit: false,
        });
      }
    }
    const candidates = query ? this.ftsReaderCandidateIds(query) : null;
    return items.filter((item) => {
      if (directory && item.directory !== directory && !item.directory.startsWith(`${directory}/`)) return false;
      if (!query) return true;
      const hay = [item.title, item.category, item.directory, item.bodyMarkdown, ...item.tags].join(" ").toLowerCase();
      return hay.includes(query) || (candidates?.has(item.id) ?? false);
    });
  }

  /** 树接口与列表同一命中语义：带 query 时用同一过滤集合派生，不能只看元数据。 */
  override async getKnowledgeTree(input: N1KnowledgeFilter = {}) {
    if (!clean(input.query)) return super.getKnowledgeTree(input);
    const matched = new Set((await this.listReaderItems(input)).map((item) => item.id));
    return knowledgeTree(this.engine, this.controlDb, { ...input, query: undefined }, matched);
  }

  /** R2：确认删除前核对当前真实快照数（只读；读不到时返回 null）。 */
  countMissingDocVersions(docId: string): number | null {
    const file = databaseFile(this.controlDb);
    if (!file) return null;
    let db: SqlDatabase | undefined;
    try {
      db = openSqlite(join(dirname(file), 'memory.sqlite'), { readOnly: true });
      const row = db.prepare('SELECT COUNT(*) AS n FROM vault_version WHERE doc_id = ?').get(docId) as { n?: unknown } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return null;
    } finally {
      try { db?.close(); } catch { /* best effort */ }
    }
  }

  private listPendingAdmissionProposals(): Array<{ proposalId: string; title: string; body: string; scopeId: string; tags?: readonly string[] }> {
    try {
      const fn = (this.engine as unknown as { getEvolutionInbox?: () => DomainResult<{ ready: readonly any[]; brewing: readonly any[] }> }).getEvolutionInbox;
      if (typeof fn !== "function") return [];
      const inbox = fn.call(this.engine);
      if (!inbox || !inbox.ok || !inbox.data) return [];
      const all = [...(inbox.data.ready ?? []), ...(inbox.data.brewing ?? [])].filter((p: any) => p && p.status === "proposed");
      const seen = new Set<string>();
      const out: Array<{ proposalId: string; title: string; body: string; scopeId: string; tags?: readonly string[] }> = [];
      for (const p of all) {
        const id = String(p.proposalId ?? "");
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({ proposalId: id, title: String(p.title ?? "待核对记忆"), body: String(p.body ?? ""), scopeId: String(p.scopeId ?? ""), tags: Array.isArray(p.tags) ? p.tags : undefined });
      }
      return out;
    } catch {
      return [];
    }
  }

  private proposalItem(proposalId: string): N1ReaderItem {
    const found = typeof this.engine.getEvolutionProposal === 'function' ? undefined
      : this.listPendingAdmissionProposals().find(p => p.proposalId === proposalId);
    if (found) {
      return {
        id: `proposal:${found.proposalId}`,
        side: "memory",
        title: safe(found.title, 120),
        category: "待核对记忆",
        versionLabel: "待核对",
        directory: "待核对",
        bodyMarkdown: readCorpusTextSafe(found.body),
        relatedIds: [],
        relatedTitles: [],
        tags: ['待核对', ...asStringArray(found.tags)], status: 'proposed', scopeKind: 'role', scopeId: found.scopeId,
        sourceFilePath: null,
        sourceSessionId: null,
        sourceSessionTitle: null,
        provenanceText: "来自知识页摘录的记忆准入提案，采纳后才会成为正式记忆。",
        updatedAt: new Date().toISOString(),
        canEdit: false,
      };
    }
    if (typeof this.engine.getEvolutionProposal === 'function') {
      const r = this.engine.getEvolutionProposal(proposalId);
      if (r.ok && ['proposed', 'rejected'].includes(r.data.status)) {
        const p = r.data;
        const label = p.status === 'rejected' ? '已拒绝' : '待核对';
        return {
          id: `proposal:${p.proposalId}`, side: 'memory', title: safe(p.title, 120), category: `${label}记忆`, versionLabel: label,
          status: p.status, scopeKind: 'role', scopeId: p.scopeId,
          directory: label, bodyMarkdown: readCorpusTextSafe(p.body), relatedIds: [], relatedTitles: [], tags: [label, ...asStringArray(p.tags)],
          sourceFilePath: null, sourceSessionId: null, sourceSessionTitle: null,
          provenanceText: p.status === 'rejected' ? '这条提案已拒绝，没有成为正式记忆。' : '记忆提案，采纳后才会成为正式记忆。',
          updatedAt: String(p.proposedAt ?? new Date().toISOString()), canEdit: false,
        };
      }
    }
    throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到这条待核对记录（可能已处理）", 404);
  }

  async getReaderItem(id: string, options?: { forEdit?: boolean }): Promise<N1ReaderItem> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix === "proposal" || prefix === "adm") return this.proposalItem(rawId);
    if (prefix === "doc") return this.docItem(rawId, options?.forEdit !== false);
    if (prefix === "folder") return this.folderItem(rawId);
    if (prefix === "mem" || prefix === "memory") return this.memoryItem(rawId);
    if (prefix === "skill") return this.skillItem(rawId);
    throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到这条查阅记录", 404);
  }

  async getItemProvenance(id: string): Promise<{ title: string; body: string; items: N1ProvenanceItem[] }> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix === "folder") {
      const folders = folderPathSet(this.listDocs(undefined, 2000).map((doc) => doc.relPath));
      if (!folders.includes(rawId)) throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到该知识库目录", 404);
      return { title: "目录来源", body: `真实知识库目录：${rawId}`, items: [] };
    }
    if (prefix === "skill") {
      try {
        const item = this.skillItem(rawId);
        if (item.id !== `skill:${rawId}`) throw new Error("function id mismatch");
      } catch {
        throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到该职能来源", 404);
      }
      return { title: "职能来源", body: "该职能来自真实职能表与版本记录。", items: [] };
    }
    // 待审提案（proposal:）与准入记录（adm:，图谱 pendingCheck 节点的 readerRef）都指向
    // mem_admissions 的 admission 节点：它保存了提案已留存的 source_refs，不能当正式记忆查。
    const kind = prefix === "doc" ? "vault_doc"
      : prefix === "mem" || prefix === "memory" ? "memory"
      : prefix === "proposal" || prefix === "adm" ? "admission"
      : null;
    if (kind === null) throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到这条查阅记录的来源", 404);
    const graph = unwrap(this.engine.resolveProvenance2Hop(kind, rawId));
    const relLabels: Record<string, string> = {
      belongs_to_project: "所属项目", derived_from: "来源出处", proposed_from: "摘录自",
      written_by: "写入记录", edited_in: "修改记录", related_to: "相关条目", references: "引用了",
    };
    const humanExcerpt = (raw: string, limit: number) => {
      let s = String(raw ?? "");
      // Strip nested JSON objects inside-out so multi-level payloads never leak into reader-facing provenance.
      for (let round = 0; round < 6; round++) s = s.replace(/\{[^{}]{0,1000}\}/g, " ");
      s = s
        .replace(/sha256:[a-f0-9]+|[a-f0-9]{40,}/gi, " ")
        .replace(/\bsha256\b\s*[:=]?\s*\S*/gi, " ")
        .replace(/\b(projectKey|filePath|scopeId)\b\s*[:=]\s*\S+/g, " ")
        .replace(/\bscopeId\s*[:=]\s*\S+/g, " ")
        .replace(/\bsha256\b/gi, "记录")
        .replace(/[{}"]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      return safe(s, limit);
    };
    /** 结构化条目摘录：剥 frontmatter 与代码围栏符号，保留可读文字，限长并剔除空摘录。 */
    const cleanProvenanceExcerpt = (raw: unknown, limit: number) => {
      let s = String(raw ?? "").replace(/\r\n?/g, "\n");
      // 图谱摘录可能已被 makeSnippet 压成单行：同时剥行式与单行 `--- key: value ---` frontmatter 块。
      s = s.replace(/^\uFEFF?\s*---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/, "");
      s = s.replace(/(?:^|\s)---\s+(?=[\s\S]{0,600}?:)[\s\S]{0,600}?\s---(?=\s|$)/g, " ");
      for (let round = 0; round < 6; round++) s = s.replace(/\{[^{}]{0,1000}\}/g, " ");
      s = s
        .replace(/^\s*(?:```|~~~)[^\n]*$/gm, " ")
        .replace(/`+/g, " ")
        .replace(/(?:^|\s)#{1,6}\s+/g, " ")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2")
        .replace(/\[\[([^\]]+)\]\]/g, "$1")
        .replace(/sha256:[a-f0-9]+|[a-f0-9]{40,}/gi, " ")
        .replace(/\bsha256\b\s*[:=]?\s*\S*/gi, " ")
        .replace(/\b(projectKey|filePath|scopeId)\b\s*[:=]\s*\S+/g, " ")
        .replace(/\bsha256\b/gi, "记录")
        .replace(/[{}"]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!s) return "";
      const cleaned = readCorpusTextSafe(s).replace(/\s+/g, " ").trim();
      if (!cleaned) return "";
      return cleaned.length <= limit ? cleaned : `${truncateCodePoints(cleaned, limit)}…`;
    };
    const lines = [humanExcerpt(graph.root.title, 160), humanExcerpt(graph.root.excerpt, 600)].filter(Boolean);
    for (const edge of [...graph.hop1, ...graph.hop2]) {
      const relName = relLabels[String(edge.rel)] ?? "相关记录";
      const excerpt = humanExcerpt(edge.node.excerpt, 240);
      const nodeTitle = humanExcerpt(String(edge.node.title ?? ""), 160);
      lines.push(`- ${relName} · ${nodeTitle}${excerpt && excerpt !== nodeTitle ? `：${excerpt}` : ""}`);
    }
    const items: N1ProvenanceItem[] = [];
    const pushItem = (rel: string, titleRaw: unknown, excerptRaw: unknown) => {
      const excerpt = cleanProvenanceExcerpt(excerptRaw, 220);
      if (!excerpt) return;
      items.push({
        rel,
        relLabel: rel === "root" ? "当前条目" : (relLabels[rel] ?? "相关记录"),
        title: humanExcerpt(String(titleRaw ?? ""), 120),
        excerpt,
      });
    };
    pushItem("root", graph.root.title, graph.root.excerpt);
    for (const edge of [...graph.hop1, ...graph.hop2]) {
      pushItem(String(edge.rel), edge.node.title, edge.node.excerpt);
    }
    return { title: `来源：${safe(graph.root.title, 120)}`, body: readCorpusTextSafe(lines.join("\n")), items };
  }

  async excerptToMemory(input: { sourceId: string; text: string; title?: string }): Promise<{ memoryId: string }> {
    const text = clean(input.text);
    if (!text) throw new N1KnowledgeError("INVALID_EXCERPT", "摘录内容不能为空", 400);
    const source = await this.getReaderItem(input.sourceId, { forEdit: false });
    const { prefix, id } = splitReaderId(input.sourceId);
    const sourceKind = prefix === "doc" ? "vault_doc" : prefix === "mem" ? "memory" : prefix;
    const created = unwrap(this.engine.proposeEvolutionItem({
      scopeId: "role:knowledge",
      kind: "lesson",
      title: clean(input.title) || `摘录：${source.title}`,
      body: text,
      proposedBy: "panel:knowledge",
      proposerKind: "panel",
      autoPreflight: true,
      sourceRefs: [{ kind: sourceKind, id }],
    }));
    const pf = (this.engine as unknown as { preflightEvolutionProposal?: (id: string) => DomainResult<unknown> }).preflightEvolutionProposal;
    if (typeof pf === "function" && (created as { readyState?: string }).readyState !== "ready") {
      try { pf.call(this.engine, created.proposalId); } catch { /* proposal still appears in pending list */ }
    }
    return { memoryId: created.proposalId };
  }

  async reviewMemoryItem(input: { memoryId: string; action: "approve" | "reject" }, actorId = "human:owner", attribution?: ServiceAttribution): Promise<void> {
    const memoryId = clean(input.memoryId).replace(/^(?:proposal|memory):/, "");
    if (!memoryId) throw new N1KnowledgeError("INVALID_MEMORY_ID", "记忆标识不能为空", 400);
    if (input.action !== "approve" && input.action !== "reject") throw new N1KnowledgeError("INVALID_REVIEW_INPUT", "请选择要核对记忆的处理方式", 400);
    if (input.action === "approve") {
      const pf = (this.engine as unknown as { preflightEvolutionProposal?: (id: string) => DomainResult<unknown> }).preflightEvolutionProposal;
      const propGetter = (this.engine as unknown as { getEvolutionProposal?: (id: string) => DomainResult<{ readyState?: string; status?: string }> }).getEvolutionProposal;
      if (typeof pf === "function" && typeof propGetter === "function") {
        try {
          const current = propGetter.call(this.engine, memoryId);
          if (current?.ok && current.data && current.data.readyState !== "ready" && current.data.status !== undefined) {
            pf.call(this.engine, memoryId);
          }
        } catch { /* proceed to adopt gate, which enforces ready state honestly */ }
      }
    }
    const result = input.action === "approve"
      ? this.engine.adoptEvolutionProposal({
          proposalId: memoryId,
          actorId,
          actorKind: attribution?.actorKind ?? "human",
          humanApprovalVerified: true,
          attribution: attribution?.attribution,
        })
      : this.engine.rejectEvolutionProposal({
          proposalId: memoryId,
          reason: "知识记忆页拒绝",
          actorId,
          actorKind: attribution?.actorKind ?? "human",
          attribution: attribution?.attribution,
        });
    unwrap(result as DomainResult<unknown>);
  }

  async updateReaderDocument(id: string, bodyMarkdown: string, expectedBase: N1DocumentBase, actorId = "human:owner", attribution?: ServiceAttribution): Promise<N1ReaderItem> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix !== "doc") throw new N1KnowledgeError("READER_ITEM_NOT_EDITABLE", "记忆与职能不能直接编辑", 400);
    if (typeof bodyMarkdown !== "string") throw new N1KnowledgeError("INVALID_DOCUMENT_BODY", "正文必须是字符串", 400);
    const invalidBase = (): never => { throw new N1KnowledgeError('INVALID_BASE', '缺少原始版本，请刷新后重新编辑', 400); };
    if (!expectedBase || typeof expectedBase !== 'object' || Array.isArray(expectedBase)) return invalidBase();
    if (expectedBase.version === undefined && expectedBase.sha256 === undefined) return invalidBase();
    if (expectedBase.version !== undefined && (typeof expectedBase.version !== 'number' || !Number.isInteger(expectedBase.version) || expectedBase.version < 1)) return invalidBase();
    if (expectedBase.sha256 !== undefined && (typeof expectedBase.sha256 !== 'string' || expectedBase.sha256.trim().length === 0)) return invalidBase();
    const current = unwrap(this.engine.getVaultDocDetail(rawId));
    if (current.diskChanged === true) conflict();
    // O5: a version number alone can be reused after rollback; only the byte hash of the
    // version the editor actually read is a usable optimistic-lock baseline.
    if (expectedBase.sha256 === undefined) conflict();
    if ((expectedBase.version !== undefined && expectedBase.version !== current.currentVersion)
      || (expectedBase.sha256 !== undefined && expectedBase.sha256 !== current.contentSha256)) conflict();
    const viewBody = toLfText(readCorpusTextSafe(stripYamlFrontmatter(current.body).trim()));
    const editBody = current.sourceContent !== undefined ? toLfText(extractVaultBodyText(current.sourceContent)) : undefined;
    if (editBody !== undefined && viewBody !== editBody
      && (toLfText(bodyMarkdown) === viewBody || toLfText(bodyMarkdown).trim() === viewBody.trim()
        || (readCorpusTextSafe(editBody) !== editBody && toLfText(bodyMarkdown).includes("****") && !editBody.includes("****")))) {
      throw new N1KnowledgeError('MASKED_DOCUMENT_BODY', '这是脱敏后的查阅文本，请重新打开原文底稿后再编辑保存', 409);
    }
    unwrap(this.engine.updateVaultDocContent(
      rawId,
      { baseSha256: expectedBase.sha256, content: bodyMarkdown, mode: "body" },
      actorId,
      { actorKind: attribution?.actorKind ?? "human", attribution: attribution?.attribution },
    ));
    return this.docItem(rawId, true);
  }

  /** 重命名/移动（同根目录内）：改相对路径。走引擎公开的 moveVaultDoc（审计 + 基线 + 冲突映射）。 */
  async moveReaderDocument(
    id: string,
    relPath: string,
    actorId = "human:owner",
    attribution?: ServiceAttribution,
    expected?: { expectedRelPath?: string; baseVersion?: number },
  ): Promise<N1ReaderItem> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix !== "doc") throw new N1KnowledgeError("READER_ITEM_NOT_EDITABLE", "只有知识文档可以重命名或移动", 400);
    const move = (this.engine as unknown as {
      moveVaultDoc?: (
        docId: string,
        params: { relPath: string; expectedRelPath?: string; baseVersion?: number },
        actorId: string,
        options?: { actorKind?: string; attribution?: Record<string, unknown> },
      ) => DomainResult<unknown>;
    }).moveVaultDoc;
    if (typeof move !== "function") throw new N1KnowledgeError("VAULT_MOVE_UNAVAILABLE", "当前环境不支持重命名或移动", 501);
    const result = move.call(
      this.engine,
      rawId,
      {
        relPath,
        ...(expected?.expectedRelPath !== undefined ? { expectedRelPath: expected.expectedRelPath } : {}),
        ...(expected?.baseVersion !== undefined ? { baseVersion: expected.baseVersion } : {}),
      },
      actorId,
      { actorKind: attribution?.actorKind ?? "human", attribution: attribution?.attribution },
    );
    if (!result.ok) {
      const code = String(result.code ?? "VAULT_MOVE_FAILED");
      const status = ["VAULT_DOC_EXISTS", "VAULT_MOVE_CONFLICT", "VAULT_ROOT_MISMATCH", "VAULT_DOC_NOT_PRESENT"].includes(code)
        ? 409
        : ["VAULT_DOC_NOT_FOUND", "VAULT_FILE_MISSING"].includes(code) ? 404 : 400;
      throw new N1KnowledgeError(code, String(result.message ?? "移动失败，请重试"), status);
    }
    return this.docItem(rawId, true);
  }

  async trashReaderItem(id: string, actorId = "human:owner", attribution?: ServiceAttribution): Promise<void> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix !== "doc") throw new N1KnowledgeError("READER_ITEM_NOT_TRASHABLE", "只有知识文档可以移入回收站", 400);
    const current = unwrap(this.engine.getVaultDocDetail(rawId));
    unwrap(this.engine.trashVaultDoc(
      rawId,
      { baseSha256: current.contentSha256, reason: "知识记忆页移入回收站" },
      actorId,
      { actorKind: attribution?.actorKind ?? "human", attribution: attribution?.attribution },
    ));
  }
}
