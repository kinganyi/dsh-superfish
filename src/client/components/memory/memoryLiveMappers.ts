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
  DecisionProposalDto,
  EvolutionInboxDto,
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
  MemoryProposal,
  VaultFolder,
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

export function memoryCategorySlug(label: string): string {
  if (label === "全部") return "all";
  for (const [kind, zh] of Object.entries(MEMORY_KIND_LONG_ZH)) {
    if (zh === label) return kind;
  }
  for (const [kind, zh] of Object.entries(KIND_SHORT)) {
    if (zh === label) return kind;
  }
  const ascii = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return ascii || "other";
}

export function catalogKindSlug(kind: string): string {
  const label = memoryKindLabel(kind);
  return memoryCategorySlug(label);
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

/* ----------------------------- proposals ------------------------------ */

function proposalSnapshotBase(dto: DecisionProposalDto): {
  id: string;
  title: string;
  summary: string;
  kindLabel: string;
} {
  const title = (dto.storyCard?.proposedTitle ?? dto.title ?? "").trim() || "待确认的记忆";
  const summary = (dto.storyCard?.proposedBody ?? dto.body ?? "").trim();
  return { id: dto.proposalId, title, summary, kindLabel: memoryKindLabel(dto.kind) };
}

export function mapProposalDto(dto: DecisionProposalDto, bucket: "ready" | "brewing"): MemoryProposal {
  const { id, title, summary, kindLabel } = proposalSnapshotBase(dto);
  const snoozed = dto.preflight?.snoozed === true;
  const status = bucket === "ready" ? "pending" : "deferred";
  const linkedFunction = dto.storyCard?.provenanceKind === "function";
  return {
    id,
    title,
    summary,
    kind: dto.kind,
    proposedBy: dto.proposedBy,
    // `/evolution/inbox` only reads mem_admissions (all memory admission proposals);
    // provenanceKind === "function" merely marks a linked function, never a non-memory proposal.
    // Compact queue meta only: the section title already says these are proposals to confirm.
    sourceLabel: `${kindLabel}${linkedFunction ? " · 关联职能" : ""}${dto.scopeId ? ` · ${dto.scopeId}` : ""}`,
    evidenceQuotes: [],
    status,
    edited: false,
    snoozed,
    blockingReason: dto.preflight?.blockingReason ?? undefined,
    linkedFunction,
  };
}

export interface ProposalBuckets {
  readonly pending: readonly MemoryProposal[];
  readonly deferred: readonly MemoryProposal[];
}

export function mapInbox(dto: EvolutionInboxDto | null | undefined): ProposalBuckets {
  const ready = (dto?.ready ?? []).map((p) => mapProposalDto(p, "ready"));
  const brewing = (dto?.brewing ?? []).map((p) => mapProposalDto(p, "brewing"));
  return { pending: ready, deferred: brewing };
}

export function extractAdmissionEvidence(dto: ProvenanceGraphDto | null | undefined): { quotes: string[]; count: number } {
  const edges = [...(dto?.hop1 ?? []), ...(dto?.hop2 ?? [])];
  const seen = new Set<string>();
  const quotes: string[] = [];
  for (const edge of edges) {
    const node = edge.node;
    if (!node) continue;
    const isCorpus = node.kind === "corpus_segment";
    if (!isCorpus) continue;
    const key = node.id ?? node.excerpt ?? "";
    if (seen.has(key)) continue;
    seen.add(key);
    const text = (node.excerpt ?? "").trim();
    if (!text) continue;
    const stamp = formatDateTime(node.timestamp);
    quotes.push(stamp ? `「${text}」（${stamp}）` : `「${text}」`);
  }
  return { quotes, count: seen.size || quotes.length };
}

/**
 * Default card face excerpt for a proposal. `/evolution/inbox` `summary` is the FULL proposed
 * body; the compact queue must never dump that body into the list. Truncation is display-only —
 * editing, expanding and adopting always use the complete `summary`.
 */
export function proposalExcerpt(text: string, maxChars = 84): string {
  const clean = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  const head = chars.slice(0, maxChars).join("");
  let cut = -1;
  for (const mark of ["。", "；", "！", "？", "”", ".", ";", "!", "?"]) {
    const idx = head.lastIndexOf(mark);
    if (idx > cut) cut = idx;
  }
  if (cut >= Math.floor(maxChars * 0.55)) return `${head.slice(0, cut + 1)}…`;
  return `${head}…`;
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

export interface MemoryContextView {
  readonly quotes: readonly ContextSnippet[];
  readonly before: readonly ContextSnippet[];
  readonly after: readonly ContextSnippet[];
  readonly sessionName: string;
  readonly sessionId: string;
  readonly host: string;
  readonly originLabel: string;
}

export function mapMemoryProvenance(dto: ProvenanceGraphDto | null | undefined): MemoryContextView {
  const root = dto?.root;
  const hop1 = dto?.hop1 ?? [];
  const quotes: ContextSnippet[] = [];
  let before: ContextSnippet[] = [];
  let after: ContextSnippet[] = [];
  let sessionName = "";
  let sessionId = "";
  let host = "";
  const seen = new Set<string>();
  // A memory version inherits the predecessor's real sourceRefs (origin label + source_ref_edges
  // come straight from `sourceRefs_json` on the new row), so its corpus_segment provenance nodes
  // are direct hop1 edges. Do not depend on hop2 / supersedes hop-count tricks for edited memories.
  for (const edge of hop1) {
    const node = edge.node;
    if (!node) continue;
    if (node.kind !== "corpus_segment") continue;
    const key = node.id ?? node.excerpt ?? "";
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = (node.meta ?? {}) as Record<string, unknown>;
    const text = (typeof meta.fullText === "string" && meta.fullText.trim()) || (node.excerpt ?? "").trim();
    if (text) {
      quotes.push({
        speaker: typeof meta.role === "string" ? corpusRoleLabel(meta.role) : "当时的原话",
        time: formatDateTime(node.timestamp ?? (typeof meta.occurredAt === "string" ? meta.occurredAt : "")),
        text,
      });
    }
    if (!before.length) before = snippetList(meta.contextBefore);
    if (!after.length) after = snippetList(meta.contextAfter);
    if (!sessionName) {
      sessionName = typeof meta.title === "string" ? meta.title : "";
      sessionId = typeof meta.sessionId === "string" ? meta.sessionId : "";
      host = typeof meta.host === "string" ? meta.host : "";
    }
  }
  // The real backend memory node meta only carries { scope, kind, aiVisible } (no sourceRefs).
  // Derive the count from the real direct hop1 `source_ref` edges instead of fabricating a
  // root.meta.sourceRefs field, so contextData.originLabel is truthful on real data too.
  const directSourceRefCount = hop1.reduce(
    (count, edge) => count + (edge.rel === "source_ref" && edge.node ? 1 : 0),
    0,
  );
  const labelParts: string[] = [`来源引用 ${directSourceRefCount} 条`];
  if (quotes.length > 0) {
    labelParts.push(`来自「${sessionName || root?.title || "来源记录"}」`);
  } else {
    labelParts.push("未检索到逐字原话记录");
  }
  return {
    quotes,
    before,
    after,
    sessionName: sessionName || "来源会话",
    sessionId,
    host,
    originLabel: labelParts.join(" · "),
  };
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

export function deriveFolders(docs: readonly KnowledgeDoc[]): VaultFolder[] {
  const map = new Map<string, VaultFolder>();
  const ensure = (dir: string): void => {
    const id = folderIdFromDir(dir);
    if (!map.has(id)) map.set(id, { id, name: dir === "" ? "根目录" : dir, path: dir });
  };
  for (const doc of docs) ensure(dirnameOfRelPath(doc.relPath ?? doc.sourceLink ?? ""));
  ensure("");
  return Array.from(map.values()).sort((a, b) => a.path.localeCompare(b.path));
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
