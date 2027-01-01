/**
 * Pure mappers: real backend DTOs → view models used by the four lenses.
 * No React, no fetch — unit-testable deterministic transforms only.
 */
import { CORPUS_ROLE_ZH, MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH } from "../../i18n-labels.ts";
import type { BrainGraphEdgeDto, BrainGraphNodeDto } from "../../api.ts";
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3 } from "../../../shared/knowledge-graph-v3-contract.ts";
import type {
  BrokenLinkDto,
  CorpusGroupDto,
  CorpusSearchDto,
  GraphEdgeDto,
  GraphNodeDto,
  KnowledgeGraphDto,
  MemoryEntryDto,
  ProvenanceGraphDto,
  ReaderItemDto,
  VaultDocSummaryDto,
  VaultTrashEntryDto,
  VaultVersionItemDto,
} from "./liveMemoryApi.ts";
import type {
  ContextSnippet,
  CorpusGroup,
  CorpusHit,
  DocVersionEntry,
  GraphEdgeSpec,
  GraphNeighbor,
  GraphNodeSpec,
  GraphNodeType,
  GraphSide,
  KnowledgeDoc,
  MemoryItem,
  VaultFolderNode,
} from "./types.ts";

const KIND_SHORT: Readonly<Record<string, string>> = {
  fact: "事实",
  rule: "规则",
  lesson: "教训",
  procedure: "流程",
  preference: "偏好",
  episode: "片段",
  identity: "身份",
  artifact: "产物",
  ...MEMORY_KIND_ZH,
};

const SCOPE_LABEL: Readonly<Record<string, string>> = {
  project: "项目范围",
  role: "共享知识",
  bot: "伙伴记忆",
  session: "会话范围",
};

export function memoryKindLabel(kind: string | undefined): string {
  if (!kind) return "记忆";
  return MEMORY_KIND_LONG_ZH[kind] ?? KIND_SHORT[kind] ?? kind;
}

export function memoryScopeLabel(scopeKind: string | undefined): string {
  if (!scopeKind) return "记忆范围";
  return SCOPE_LABEL[scopeKind] ?? scopeKind;
}

/** ISO timestamp → short readable label. Returns "" for missing/invalid input. */
export function formatDateTime(iso: string | undefined | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function splitDateTime(iso: string | undefined | null): { dateLabel: string; time: string } {
  const full = formatDateTime(iso);
  if (!full) return { dateLabel: "", time: "" };
  const [dateLabel = "", time = ""] = full.split(" ");
  return { dateLabel, time };
}

export function firstLineTitle(body: string, fallback = "未命名记忆"): string {
  const line = body
    .split(/\r?\n/)
    .map((x) => x.trim())
    .find((x) => x.length > 0);
  if (!line) return fallback;
  return line.length > 18 ? `${line.slice(0, 18)}…` : line;
}

/* ------------------------------- memory ------------------------------- */

export function mapMemoryDto(dto: MemoryEntryDto): MemoryItem {
  const body = dto.body ?? "";
  const title = (dto.title ?? "").trim() || firstLineTitle(body);
  const kind = dto.kind ?? "fact";
  const scopeText = SCOPE_LABEL[dto.scopeKind ?? ""] ?? dto.scopeKind ?? "记忆范围";
  const where = dto.scopeDisplayName?.trim() || scopeText;
  const created = formatDateTime(dto.updatedAt ?? dto.createdAt);
  return {
    id: dto.entryId,
    title,
    category: memoryKindLabel(kind),
    body,
    quote: "",
    quoteTime: "",
    sourceLabel: `来自：${where}${created ? ` · ${created}` : ""}`,
    sessionName: dto.scopeDisplayName?.trim() || scopeText,
    aiVisible: dto.aiVisible !== false,
    archived: false,
    tags: dto.tags ?? [],
    contextBefore: [],
    contextAfter: [],
    originLabel: `收录范围：${where} · 类型：${memoryKindLabel(kind)}${created ? ` · 更新于 ${created}` : ""} · 来源引用 ${
      dto.sourceRefs?.length ?? 0
    } 条`,
    kind,
    scopeKind: dto.scopeKind,
    scopeId: dto.scopeId,
    updatedAt: dto.updatedAt ?? dto.createdAt,
    createdAt: dto.createdAt,
    sourceRefs: dto.sourceRefs ?? [],
  };
}

export function mapMemoryList(list: readonly MemoryEntryDto[] | null | undefined): MemoryItem[] {
  return (list ?? []).map(mapMemoryDto);
}

/* ------------------------- memory source context ---------------------- */

function toSnippet(raw: unknown, fallbackText = ""): ContextSnippet | null {
  if (typeof raw === "string") {
    return { speaker: "来源记录", time: "", text: raw };
  }
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const role = typeof rec.role === "string" ? rec.role : "";
  const text = typeof rec.text === "string" ? rec.text : typeof rec.excerpt === "string" ? rec.excerpt : fallbackText;
  if (!text) return null;
  return {
    speaker: role ? corpusRoleLabel(role) : "来源记录",
    time: formatDateTime(typeof rec.occurredAt === "string" ? rec.occurredAt : typeof rec.timestamp === "string" ? rec.timestamp : ""),
    text,
    loc: typeof rec.loc === "string" ? rec.loc : undefined,
  };
}

function snippetList(value: unknown): ContextSnippet[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => toSnippet(entry))
    .filter((s): s is ContextSnippet => s !== null)
    .slice(0, 2);
}

/* -------------------------------- vault ------------------------------- */

export function dirnameOfRelPath(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : "";
}

export function basenameOfRelPath(relPath: string): string {
  const clean = relPath.replace(/\\/g, "/");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function folderIdFromDir(dir: string): string {
  return dir === "" ? "root" : dir;
}

export function mapVaultSummary(dto: VaultDocSummaryDto): KnowledgeDoc {
  const dir = dirnameOfRelPath(dto.relPath ?? "");
  return {
    id: dto.docId,
    folderId: folderIdFromDir(dir),
    title: dto.title || basenameOfRelPath(dto.relPath ?? "") || "未命名文档",
    version: dto.currentVersion ?? 0,
    content: "",
    updatedLabel: formatDateTime(dto.updatedAt),
    sourceLink: dto.relPath ?? "",
    versions: [],
    relPath: dto.relPath ?? "",
    loaded: false,
    presence: dto.presence,
    brokenLinkCount: dto.brokenLinkCount,
    createdAt: dto.updatedAt,
    updatedAt: dto.updatedAt,
  };
}

export function mapVaultSummaryList(list: readonly VaultDocSummaryDto[] | null | undefined): KnowledgeDoc[] {
  return (list ?? []).map(mapVaultSummary);
}

export function applyReaderItemToDoc(doc: KnowledgeDoc, item: ReaderItemDto): KnowledgeDoc {
  const displayBody = item.bodyMarkdown ?? doc.content;
  const editBody =
    typeof item.editBodyMarkdown === "string"
      ? item.editBodyMarkdown
      : item.canEdit === false
        ? undefined
        : doc.editContent ?? displayBody;
  const canEdit = typeof item.editBodyMarkdown === "string" ? true : item.canEdit === true || doc.canEdit === true;
  // 正文配图：item.bodyMarkdown 为 string（含空串）视为完整 reader 文档，配图与图注只取 item 的合法值
  // （figureAsset 非 artworkV1/V2 即 undefined；figureCaption 非非空字符串即 undefined，绝不回退旧图）；
  // 仅当 item.bodyMarkdown 非 string（部分 DTO）时才保留 doc 原值。绝不给无图文档补图、不写入任意 URL。
  const isFullReaderItem = typeof item.bodyMarkdown === "string";
  const figureAsset = isFullReaderItem
    ? item.figureAsset === "artworkV1" || item.figureAsset === "artworkV2"
      ? item.figureAsset
      : undefined
    : doc.figureAsset;
  const figureCaption = isFullReaderItem
    ? typeof item.figureCaption === "string" && item.figureCaption.trim().length > 0
      ? item.figureCaption
      : undefined
    : doc.figureCaption;
  // 先从 doc 剥掉旧配图键，避免 ...doc 把已清除的 figureAsset/figureCaption 重新带回结果对象。
  const { figureAsset: _prevAsset, figureCaption: _prevCaption, ...docRest } = doc;
  return {
    ...docRest,
    title: item.title || doc.title,
    content: displayBody,
    editContent: editBody,
    canEdit: item.canEdit === false && typeof item.editBodyMarkdown !== "string" ? false : canEdit,
    version: item.version ?? doc.version,
    baseSha256: item.sha256 ?? doc.baseSha256,
    loaded: true,
    updatedLabel: formatDateTime(item.updatedAt) || doc.updatedLabel,
    updatedAt: item.updatedAt ?? doc.updatedAt,
    ...(figureAsset !== undefined ? { figureAsset } : {}),
    ...(figureCaption !== undefined ? { figureCaption } : {}),
  };
}

const ZH_COLLATOR = new Intl.Collator("zh-Hans-CN", { numeric: true });

/**
 * Multi-level directory tree over `relPath` (ported from 2.X `MemoryVaultPage.tsx`):
 * every intermediate ancestor directory is materialized even when it holds no direct file,
 * and each folder node's `name` is ONLY its own last segment (never the whole `a/b/c` path).
 */
export function buildVaultTree(docs: readonly KnowledgeDoc[]): VaultFolderNode {
  const root: VaultFolderNode = { path: "", name: "全部文档", folders: [], docs: [], totalDocs: 0 };
  const folderMap = new Map<string, VaultFolderNode>([["", root]]);

  const getOrCreateFolder = (dirPath: string): VaultFolderNode => {
    const existing = folderMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/");
    const name = parts[parts.length - 1] ?? dirPath;
    const parentPath = parts.slice(0, -1).join("/");
    const parent = getOrCreateFolder(parentPath);
    const created: VaultFolderNode = { path: dirPath, name, folders: [], docs: [], totalDocs: 0 };
    parent.folders.push(created);
    folderMap.set(dirPath, created);
    return created;
  };

  for (const doc of docs) {
    const cleanRel = (doc.relPath ?? doc.sourceLink ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = cleanRel.split("/").filter(Boolean);
    const dirPath = parts.length > 1 ? parts.slice(0, -1).join("/") : "";
    getOrCreateFolder(dirPath).docs.push(doc);
  }

  const sortAndCount = (node: VaultFolderNode): number => {
    node.folders.sort((a, b) => ZH_COLLATOR.compare(a.name, b.name));
    node.docs.sort((a, b) => ZH_COLLATOR.compare(a.title, b.title));
    let count = node.docs.length;
    for (const child of node.folders) {
      count += sortAndCount(child);
    }
    node.totalDocs = count;
    return count;
  };
  sortAndCount(root);
  return root;
}

/** Every ancestor folder of one document, top-down (`a`, `a/b`, `a/b/c`). */
export function ancestorFolderPaths(relPath: string): string[] {
  const parts = (relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean);
  const res: string[] = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    res.push(parts.slice(0, i + 1).join("/"));
  }
  return res;
}

/** Flatten all non-root folder nodes (used to keep the flat `folders` summary field accurate). */
export function flattenVaultFolders(root: VaultFolderNode): Array<{ id: string; name: string; path: string }> {
  const out: Array<{ id: string; name: string; path: string }> = [];
  const walk = (node: VaultFolderNode): void => {
    for (const child of node.folders) {
      out.push({ id: folderIdFromDir(child.path), name: child.name, path: child.path });
      walk(child);
    }
  };
  walk(root);
  return out;
}

export interface VaultTreeFilterResult {
  readonly tree: VaultFolderNode;
  readonly totalDocs: number;
  /** Folder paths present in the filtered tree — every one is an ancestor chain of a real match. */
  readonly expandedFolderPaths: string[];
}

/** Recursively keep folders that contain matching descendants (or own matching docs). */
export function filterVaultTree(root: VaultFolderNode, query: string): VaultTreeFilterResult {
  const q = query.trim().toLowerCase();
  const collectPaths = (node: VaultFolderNode, into: string[]): void => {
    if (node.path) into.push(node.path);
    for (const child of node.folders) collectPaths(child, into);
  };
  if (!q) {
    const expandedFolderPaths: string[] = [];
    collectPaths(root, expandedFolderPaths);
    return { tree: root, totalDocs: root.totalDocs, expandedFolderPaths };
  }
  const visit = (node: VaultFolderNode): VaultFolderNode | null => {
    const docs = node.docs.filter((d) => {
      const hay = `${d.title} ${d.relPath ?? d.sourceLink ?? ""}`.toLowerCase();
      return hay.includes(q);
    });
    const folders: VaultFolderNode[] = [];
    for (const child of node.folders) {
      const filtered = visit(child);
      if (filtered) folders.push(filtered);
    }
    const totalDocs = docs.length + folders.reduce((sum, f) => sum + f.totalDocs, 0);
    if (node.path !== "" && totalDocs === 0) return null;
    return { path: node.path, name: node.name, folders, docs, totalDocs };
  };
  const tree = visit(root) ?? { path: root.path, name: root.name, folders: [], docs: [], totalDocs: 0 };
  const expandedFolderPaths: string[] = [];
  collectPaths(tree, expandedFolderPaths);
  return { tree, totalDocs: tree.totalDocs, expandedFolderPaths };
}

/* ------------------------- Markdown reading aids ---------------------- */

export interface FrontmatterField {
  readonly key: string;
  readonly value: string;
}

/** Extract leading `--- ... ---` frontmatter into tidy key/value rows and return body without it. */
export function parseFrontmatterBlock(raw: string): { fields: FrontmatterField[]; body: string } {
  const norm = (raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(norm);
  if (!match) return { fields: [], body: norm };
  let rows: FrontmatterField[] = [];
  let lastKey = "";
  let lastKeyStart = -1;
  for (const line of (match[1] ?? "").split("\n")) {
    const kv = /^\s*([A-Za-z0-9_\-一-龥]+)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      lastKey = kv[1] ?? "";
      let value = (kv[2] ?? "").trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
      if (value.length > 160) value = `${value.slice(0, 160)}…`;
      lastKeyStart = rows.length;
      if (rows.length >= 12) continue;
      rows.push({ key: lastKey, value });
      continue;
    }
    const listItem = /^\s+-\s+(.+)$/.exec(line);
    if (listItem && lastKey && lastKeyStart >= 0 && lastKeyStart < rows.length) {
      const item = (listItem[1] ?? "").trim().replace(/^(['"])|(['"])$/g, "");
      if (item) {
        const prev = rows[lastKeyStart]!;
        const nextValue = prev.value ? `${prev.value}、${item}` : item;
        rows[lastKeyStart] = {
          key: prev.key,
          value: nextValue.length > 160 ? `${nextValue.slice(0, 160)}…` : nextValue,
        };
      }
    }
  }
  rows = rows.filter((f) => f.value.trim() !== "");
  return { fields: rows, body: norm.slice(match[0].length) };
}

/**
 * Render `[[target]]` / `[[target|label]]` as clean inline chips (`<code>` pill in the reader)
 * outside code fences and inline code spans. Using a chip rather than a relative `<a href>`
 * prevents a wikilink click from navigating the host webview away from SuperFish.
 */
export function formatWikilinksForReader(markdown: string): string {
  const lines = (markdown ?? "").replace(/\r\n?/g, "\n").split("\n");
  let inFence = false;
  return lines
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .split(/(`[^`\n]*`)/g)
        .map((part, idx) => {
          if (idx % 2 === 1) return part;
          return part.replace(
            /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g,
            (_all, rawTarget: string, rawLabel: string | undefined) => {
              const label = (rawLabel ?? rawTarget).trim() || rawTarget.trim();
              const safeLabel = label.replace(/`/g, "'").trim();
              return safeLabel ? `\`${safeLabel}\`` : "";
            },
          );
        })
        .join("");
    })
    .join("\n");
}

export function mapVersionItem(item: VaultVersionItemDto, currentVersion: number): DocVersionEntry {
  return {
    version: item.version,
    timeLabel: formatDateTime(item.createdAt),
    note: item.version === currentVersion ? "当前版本" : "历史版本快照",
    contentSnapshot: "",
    sha256: item.sha256,
    createdAt: item.createdAt,
    current: item.version === currentVersion,
  };
}

export function slugifyDocFileStem(title: string): string {
  const clean = title
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 48);
  return clean || "未命名文档";
}

export function buildUniqueRelPath(dir: string, title: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((p) => p.toLowerCase()));
  const stem = slugifyDocFileStem(title);
  const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
  let candidate = `${prefix}${stem}.md`;
  let n = 2;
  while (taken.has(candidate.toLowerCase())) {
    candidate = `${prefix}${stem}-${n}.md`;
    n += 1;
  }
  return candidate;
}

/* ------------------------------- corpus ------------------------------- */

const HOST_ZH: Readonly<Record<string, string>> = {
  dsh: "桌面会话",
  cli: "命令行会话",
  feishu: "飞书",
  lark: "飞书",
  wecom: "企业微信",
  cron: "定时任务",
  import: "导入记录",
  sample: "示例来源",
};

export function corpusHostLabel(host: string | undefined): string {
  if (!host) return "未知来源";
  return HOST_ZH[host.toLowerCase()] ?? host;
}

export function corpusRoleLabel(role: string | undefined): string {
  if (!role) return "记录";
  const zh = CORPUS_ROLE_ZH[role];
  if (role === "user") return "你";
  return zh ?? role;
}

export function mapCorpusGroup(group: CorpusGroupDto): CorpusGroup {
  const host = group.host ?? "";
  const sourceLabel = corpusHostLabel(host);
  const title = group.title?.trim() || group.sessionId;
  const hits: CorpusHit[] = (group.hits ?? []).map((hit) => {
    const occurred = hit.occurredAt ?? "";
    const dt = splitDateTime(occurred);
    return {
      id: String(hit.segmentId),
      segmentId: hit.segmentId,
      volumeId: hit.volumeId ?? group.volumeId ?? "hot",
      sessionId: group.sessionId,
      host,
      source: sourceLabel,
      dateLabel: dt.dateLabel,
      time: dt.time,
      speaker: corpusRoleLabel(hit.role),
      role: hit.role ?? "",
      sessionName: title,
      text: hit.snippet ?? "",
      snippet: hit.snippet ?? "",
      occurredAt: occurred,
      loc: hit.loc ?? "",
    };
  });
  return {
    sessionId: group.sessionId,
    host,
    volumeId: group.volumeId ?? "hot",
    title,
    sourceLabel,
    hitCount: group.hitCount ?? hits.length,
    hits,
    lastEventAt: formatDateTime(group.lastEventAt),
  };
}

export interface CorpusSearchView {
  readonly groups: readonly CorpusGroup[];
  readonly warnings: readonly string[];
}

export function mapCorpusSearch(dto: CorpusSearchDto | null | undefined): CorpusSearchView {
  return {
    groups: (dto?.items ?? []).map(mapCorpusGroup),
    warnings: dto?.warnings ?? [],
  };
}

export interface CorpusContextView {
  readonly segmentId: number;
  readonly text: string;
  readonly excerpt: string;
  readonly roleLabel: string;
  readonly occurredAt: string;
  readonly host: string;
  readonly sessionId: string;
  readonly volumeId: string;
  readonly sessionTitle: string;
  readonly before: readonly ContextSnippet[];
  readonly after: readonly ContextSnippet[];
  readonly relatedMemories: readonly { readonly id: string; readonly title: string; readonly excerpt: string }[];
}

export interface CorpusTranscriptSegmentLike {
  readonly id: number;
  readonly role?: string;
  readonly occurredAt?: string;
  readonly text: string;
}

export interface CorpusTranscriptLike {
  readonly session?: { readonly title?: string };
  readonly segments?: readonly CorpusTranscriptSegmentLike[];
}

/** Replace raw provenance texts with the masked transcript copy (corpus-transcript.ts:36-52). */
export function applyMaskedTranscriptContext(
  prov: CorpusContextView,
  transcript: CorpusTranscriptLike | null | undefined,
  segmentId: number,
): CorpusContextView | null {
  const segments = transcript?.segments ?? [];
  const idx = segments.findIndex((s) => Number(s.id) === segmentId);
  if (idx < 0) return null;
  const cur = segments[idx]!;
  const toSnippet = (s: CorpusTranscriptSegmentLike): ContextSnippet => ({
    speaker: corpusRoleLabel(s.role),
    time: formatDateTime(s.occurredAt),
    text: s.text,
  });
  return {
    ...prov,
    text: cur.text,
    excerpt: cur.text.slice(0, 220),
    roleLabel: corpusRoleLabel(cur.role),
    occurredAt: formatDateTime(cur.occurredAt) || prov.occurredAt,
    sessionTitle: transcript?.session?.title || prov.sessionTitle,
    before: segments.slice(Math.max(0, idx - 2), idx).map(toSnippet),
    after: segments.slice(idx + 1, idx + 3).map(toSnippet),
  };
}

/** Fallback when transcript is unavailable: use the single masked segment detail only. */
export function applyMaskedSegmentContext(
  prov: CorpusContextView,
  segment: { readonly id?: number; readonly role?: string; readonly occurredAt?: string; readonly text: string } | null | undefined,
): CorpusContextView | null {
  if (!segment || typeof segment.text !== "string") return null;
  return {
    ...prov,
    text: segment.text,
    excerpt: segment.text.slice(0, 220),
    roleLabel: corpusRoleLabel(segment.role ?? ""),
    occurredAt: formatDateTime(segment.occurredAt) || prov.occurredAt,
    before: [],
    after: [],
  };
}

export function mapCorpusProvenance(segmentId: number, dto: ProvenanceGraphDto | null | undefined): CorpusContextView {
  const root = dto?.root;
  const meta = (root?.meta ?? {}) as Record<string, unknown>;
  const memoryNodes = new Map<string, { id: string; title: string; excerpt: string }>();
  for (const edge of [...(dto?.hop1 ?? []), ...(dto?.hop2 ?? [])]) {
    const node = edge.node;
    if (!node || node.kind !== "memory" || edge.rel !== "derived_memory") continue;
    if (!node.id || memoryNodes.has(node.id)) continue;
    memoryNodes.set(node.id, {
      id: node.id,
      title: node.title || "已沉淀的记忆",
      excerpt: node.excerpt ?? "",
    });
  }
  return {
    segmentId,
    text: typeof meta.fullText === "string" ? meta.fullText : root?.excerpt ?? "",
    excerpt: root?.excerpt ?? "",
    roleLabel: corpusRoleLabel(typeof meta.role === "string" ? meta.role : ""),
    occurredAt: formatDateTime(typeof meta.occurredAt === "string" ? meta.occurredAt : root?.timestamp),
    host: typeof meta.host === "string" ? meta.host : "",
    sessionId: typeof meta.sessionId === "string" ? meta.sessionId : "",
    volumeId: typeof meta.volumeId === "string" ? meta.volumeId : "hot",
    sessionTitle: typeof meta.title === "string" ? meta.title : "",
    before: snippetList(meta.contextBefore),
    after: snippetList(meta.contextAfter),
    relatedMemories: Array.from(memoryNodes.values()),
  };
}

/* -------------------------------- graph ------------------------------- */

export const GRAPH_KIND_LABEL: Readonly<Record<GraphNodeType, string>> = Object.freeze({
  memory: "记忆",
  doc: "文档",
  folder: "目录",
  skill: "职能",
  pending: "待核对提案",
  other: "关联项",
});

export function mapGraphNodeKind(raw: string | undefined): GraphNodeType {
  if (raw === "memory") return "memory";
  if (raw === "doc" || raw === "vault_doc") return "doc";
  if (raw === "folder") return "folder";
  if (raw === "skill" || raw === "function") return "skill";
  return "other";
}

function idAfterPrefix(id: string, prefix: string): string | undefined {
  return id.startsWith(prefix) ? id.slice(prefix.length) : undefined;
}

function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join("")}…`;
}

function normalizeGraphSide(raw: unknown): GraphSide | undefined {
  return raw === "knowledge" || raw === "memory" ? raw : undefined;
}

function inferNodeSide(kind: GraphNodeType): GraphSide {
  return kind === "doc" || kind === "folder" ? "knowledge" : "memory";
}

export function mapGraphNode(dto: GraphNodeDto): GraphNodeSpec {
  const rawId = dto.id ?? "";
  // Real backend graph nodes for pending admission proposals use `id: "proposal:*"` with
  // `kind: "memory"` and `pendingCheck: true` (n1-knowledge-service.ts:436-454). They are NOT
  // memory entries, so never derive a memoryId from them.
  const isProposal = rawId.startsWith("proposal:") || dto.kind === "proposal";
  const kind: GraphNodeType = isProposal ? "pending" : mapGraphNodeKind(dto.kind);
  const title = (dto.title ?? "").trim() || rawId;
  const memoryId = kind === "memory" ? idAfterPrefix(rawId, "memory:") : undefined;
  const docId = kind === "doc" ? idAfterPrefix(rawId, "doc:") : undefined;
  const proposalId = isProposal ? rawId.slice("proposal:".length) : undefined;
  const rawRefs = dto.sourceRefs ?? [];
  const refs = rawRefs
    .map((r) => (typeof r === "string" ? r : r && typeof r === "object" ? JSON.stringify(r) : ""))
    .filter((s) => s.length > 0)
    .slice(0, 6);
  return {
    id: rawId,
    kind,
    side: normalizeGraphSide(dto.side) ?? inferNodeSide(kind),
    label: truncateChars(title, kind === "memory" || kind === "skill" ? 5 : 8),
    fullLabel: title,
    x: 0,
    y: 0,
    memoryId,
    docId,
    proposalId,
    pendingCheck: dto.pendingCheck === true || isProposal,
    originSnippet: (dto.preview ?? "").trim() || (dto.subtitle ?? "").trim(),
    subtitle: dto.subtitle,
    preview: dto.preview,
    readerRef: dto.readerRef,
    sourceRefs: refs,
    tags: dto.tags ?? [],
    degree: dto.degree ?? 0,
    layer: typeof dto.layer === "number" ? dto.layer : 1,
    weight: typeof dto.weight === "number" ? dto.weight : dto.degree ?? 0,
    clusterKey:
      typeof dto.clusterKey === "string" && dto.clusterKey
        ? dto.clusterKey
        : typeof dto.group === "string" && dto.group
          ? dto.group
          : isProposal
            ? "admission:pending"
            : kind,
  };
}

export function mapGraphEdge(dto: GraphEdgeDto): GraphEdgeSpec {
  const rel = dto.rel ?? "关联";
  const dashed = dto.dashed === true || rel === "contains";
  return {
    id: dto.id,
    side: normalizeGraphSide(dto.side),
    from: dto.from,
    to: dto.to,
    kind: "rel",
    dashed,
    label: rel,
    rel,
    weight: typeof dto.weight === "number" ? dto.weight : 1,
  };
}

/**
 * Map the real `/graph` view-model into the shape consumed by the existing constellation
 * engine (`src/client/pages/memory/graph/constellation.ts` `arrange` / `layoutLabels`).
 */
export function toConstellationBrainNodes(nodes: readonly GraphNodeSpec[]): BrainGraphNodeDto[] {
  return nodes.map((node) => ({
    id: node.id,
    label: node.fullLabel,
    kind: node.kind === "memory" ? "memory" : node.kind === "skill" ? "function" : "vault_doc",
    groupKey: node.kind,
    colorTag: node.tags?.[0] ?? node.kind,
    degree: node.degree ?? 0,
    hop: Math.max(0, (node.layer ?? 1) - 1),
    meta: {
      layer: node.layer ?? 1,
      nodeKind: node.kind,
      pendingCheck: node.pendingCheck === true,
    },
  }));
}

export function toConstellationBrainEdges(edges: readonly GraphEdgeSpec[]): BrainGraphEdgeDto[] {
  return edges.map((edge) => ({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    rel: edge.rel,
    weight: edge.weight ?? 1,
    dashed: edge.dashed,
  }));
}

/** View-model → v3 node shape consumed by the shared `GraphCanvas` (keeps side/layer real). */
export function toKnowledgeGraphNodeV3(node: GraphNodeSpec): KnowledgeGraphNodeV3 {
  const side = node.side ?? inferNodeSide(node.kind);
  const kind: KnowledgeGraphNodeV3["kind"] =
    node.kind === "doc" || node.kind === "folder" || node.kind === "skill" ? node.kind : "memory";
  const layer: 1 | 2 | 3 = node.layer === 2 || node.layer === 3 ? node.layer : 1;
  const tags = [...(node.tags ?? [])];
  return {
    id: node.id,
    side,
    kind,
    title: node.fullLabel || node.label || node.id,
    subtitle: node.subtitle ?? "",
    preview: node.preview ?? "",
    layer,
    distance: Math.max(0, layer - 1),
    degree: node.degree ?? 0,
    clusterKey: node.clusterKey ?? (node.kind === "pending" ? "admission:pending" : node.kind),
    group: node.clusterKey,
    weight: node.weight,
    pendingCheck: node.pendingCheck === true,
    tags,
    readerRef: node.readerRef ?? "",
    sourceRefs: [...(node.sourceRefs ?? [])],
    meta: { tags, relCount: node.degree ?? 0, sourceRefs: [...(node.sourceRefs ?? [])] },
  };
}

/** View-model → v3 edge shape; `side` is supplied by the caller after endpoint verification. */
export function toKnowledgeGraphEdgeV3(edge: GraphEdgeSpec, side: GraphSide): KnowledgeGraphEdgeV3 {
  return {
    id: edge.id,
    side,
    from: edge.from,
    to: edge.to,
    rel: edge.rel,
    weight: edge.weight ?? 1,
    dashed: edge.dashed,
  };
}

export interface GraphMetaView {
  readonly present: boolean;
  readonly truncated: boolean;
  readonly totalKnowledgeNodes: number;
  readonly totalMemoryNodes: number;
  readonly shownKnowledge: number;
  readonly shownMemory: number;
}

export interface GraphCountsView {
  readonly knowledge?: { readonly docs?: number; readonly links?: number };
  readonly memory?: { readonly memories?: number; readonly skills?: number };
}

export interface GraphView {
  readonly nodes: readonly GraphNodeSpec[];
  readonly edges: readonly GraphEdgeSpec[];
  readonly totals: { readonly nodes: number; readonly edges: number };
  /** Real service totals / truncation metadata — never replaced by returned-array lengths. */
  readonly meta: GraphMetaView;
  /** Real `knowledgeCount` / `memoryCount` (full DB / service totals reported by the endpoint). */
  readonly counts: GraphCountsView;
}

export function mapKnowledgeGraph(dto: KnowledgeGraphDto | null | undefined): GraphView {
  const nodes = (dto?.nodes ?? []).map(mapGraphNode);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (dto?.edges ?? []).map(mapGraphEdge).filter((e) => ids.has(e.from) && ids.has(e.to));
  const knowledgeReturned = nodes.filter((n) => n.side === "knowledge").length;
  const memoryReturned = nodes.length - knowledgeReturned;
  const metaDto = dto?.meta;
  const numberOr = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fallback;
  const meta: GraphMetaView = {
    present: Boolean(metaDto),
    truncated: metaDto?.truncated === true,
    totalKnowledgeNodes: numberOr(metaDto?.totalKnowledgeNodes, knowledgeReturned),
    totalMemoryNodes: numberOr(metaDto?.totalMemoryNodes, memoryReturned),
    shownKnowledge: numberOr(metaDto?.shownKnowledge, knowledgeReturned),
    shownMemory: numberOr(metaDto?.shownMemory, memoryReturned),
  };
  const counts: GraphCountsView = {
    knowledge: dto?.knowledgeCount
      ? { docs: dto.knowledgeCount.docs, links: dto.knowledgeCount.links }
      : undefined,
    memory: dto?.memoryCount
      ? { memories: dto.memoryCount.memories, skills: dto.memoryCount.skills }
      : undefined,
  };
  return { nodes, edges, totals: { nodes: nodes.length, edges: edges.length }, meta, counts };
}

/**
 * Deterministic star/cluster layout on a 1080×620 canvas (never random).
 * Highest-degree node sits at the centre; the rest are placed by type groups on rings.
 */
export function layoutGraph(nodes: readonly GraphNodeSpec[], edges: readonly GraphEdgeSpec[]): GraphNodeSpec[] {
  if (nodes.length === 0) return [];
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }
  const enriched = nodes.map((n) => ({ ...n, degree: Math.max(n.degree ?? 0, degree.get(n.id) ?? 0) }));
  const sorted = [...enriched].sort((a, b) => {
    if ((b.degree ?? 0) !== (a.degree ?? 0)) return (b.degree ?? 0) - (a.degree ?? 0);
    return a.id.localeCompare(b.id);
  });
  const center = sorted[0]!;
  const kindOrder: Record<GraphNodeType, number> = { memory: 0, doc: 1, folder: 2, pending: 3, skill: 4, other: 5 };
  const rest = sorted.slice(1).sort((a, b) => {
    if (kindOrder[a.kind] !== kindOrder[b.kind]) return kindOrder[a.kind] - kindOrder[b.kind];
    if ((b.degree ?? 0) !== (a.degree ?? 0)) return (b.degree ?? 0) - (a.degree ?? 0);
    return a.id.localeCompare(b.id);
  });
  const cx = 540;
  const cy = 310;
  const result: GraphNodeSpec[] = [{ ...center, x: cx, y: cy }];
  // Ring capacities keep every label inside the 1080x620 canvas.
  const rings = [
    { capacity: 8, rx: 185, ry: 150 },
    { capacity: 16, rx: 320, ry: 240 },
    { capacity: 28, rx: 450, ry: 285 },
  ];
  let cursor = 0;
  for (let r = 0; r < rings.length && cursor < rest.length; r += 1) {
    const ring = rings[r]!;
    const count = Math.min(ring.capacity, rest.length - cursor);
    // Spread the ring evenly for the actual number of nodes placed on it.
    const offset = r === 0 ? -Math.PI / 2 : -Math.PI / 2 + r * 0.19;
    for (let i = 0; i < count; i += 1) {
      const angle = offset + (i * 2 * Math.PI) / Math.max(count, 3);
      const node = rest[cursor]!;
      result.push({
        ...node,
        x: Math.round((cx + Math.cos(angle) * ring.rx) * 10) / 10,
        y: Math.round((cy + Math.sin(angle) * ring.ry) * 10) / 10,
      });
      cursor += 1;
    }
  }
  // Overflow (extremely large graphs) placed on the outer ring deterministically.
  while (cursor < rest.length) {
    const idx = cursor - 8 - 16 - 28;
    const angle = (idx * 0.37) % (2 * Math.PI);
    result.push({
      ...rest[cursor]!,
      x: Math.round((cx + Math.cos(angle) * 460) * 10) / 10,
      y: Math.round((cy + Math.sin(angle) * 290) * 10) / 10,
    });
    cursor += 1;
  }
  return result;
}

export function graphNeighbors(
  nodes: readonly GraphNodeSpec[],
  edges: readonly GraphEdgeSpec[],
  selectedId: string,
): GraphNeighbor[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: GraphNeighbor[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    const otherId = e.from === selectedId ? e.to : e.to === selectedId ? e.from : null;
    if (!otherId) continue;
    const other = byId.get(otherId);
    if (!other) continue;
    const key = `${other.id}|${e.rel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: other.id, kind: other.kind, side: other.side, label: other.fullLabel, rel: e.rel });
  }
  return out;
}

/* --------------------------- misc small helpers ----------------------- */

export function mapTrashList(list: readonly VaultTrashEntryDto[] | null | undefined): readonly VaultTrashEntryDto[] {
  return [...(list ?? [])].sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));
}

export function brokenLinkLabel(link: BrokenLinkDto): string {
  return link.resolution === "ambiguous" ? "指向不明确" : "目标缺失";
}
