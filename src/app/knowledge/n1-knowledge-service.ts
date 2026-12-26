import type {
  KnowledgeApiClient,
  N1DocumentBase,
  N1KnowledgeFilter,
  N1CorpusExcerpt, N1CorpusQuery, N1CorpusResource, N1CorpusSegmentRef, N1CorpusWindow,
  N1GraphEdge,
  N1GraphNode,
  N1KnowledgeGraphPayload,
  N1ReaderItem,
} from "../../shared/stage-n1-contracts.ts";
import { VaultFullService } from './vault-full-service.ts';
import { CorpusExplorerService } from './corpus-explorer-service.ts';
import { N1KnowledgeError, conflict, unwrap } from './knowledge-common.ts';
export { N1KnowledgeError } from './knowledge-common.ts';
import { readCorpusTextSafe } from "../../domain/redact.ts";
import type { DomainResult } from "../../domain/types.ts";

type ReaderSide = "knowledge" | "memory";
type ServiceAttribution = {
  readonly actorKind?: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly attribution?: Record<string, unknown>;
};

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safe(value: unknown, max = 120): string {
  const text = readCorpusTextSafe(String(value ?? "")).replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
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

  private graphRaw() {
    return unwrap(this.engine.getDualBrainGraph({ humanDepth: "all", aiDepth: "all", maxNodesPerSide: 80 }));
  }

  private docNodeMap(raw: ReturnType<N1KnowledgeService["graphRaw"]>): Map<string, { hop: 1 | 2 | 3; groupKey: string; tags: string[] }> {
    const out = new Map<string, { hop: 1 | 2 | 3; groupKey: string; tags: string[] }>();
    for (const node of raw.human.nodes) {
      out.set(node.id, {
        hop: node.hop === 2 || node.hop === 3 ? node.hop : 1,
        groupKey: node.groupKey || "未分类",
        tags: asStringArray(node.meta.tags),
      });
    }
    return out;
  }

  private aiNodeMap(raw: ReturnType<N1KnowledgeService["graphRaw"]>): Map<string, { hop: 1 | 2 | 3; groupKey: string; tags: string[]; pending: boolean }> {
    const out = new Map<string, { hop: 1 | 2 | 3; groupKey: string; tags: string[]; pending: boolean }>();
    for (const node of raw.ai.nodes) {
      const status = clean(node.meta.status).toLowerCase();
      out.set(node.id, {
        hop: node.hop === 2 || node.hop === 3 ? node.hop : 1,
        groupKey: node.groupKey || "记忆",
        tags: asStringArray(node.meta.tags),
        pending: ["pending", "pending_check", "pending_review", "proposed", "review"].includes(status),
      });
    }
    return out;
  }

  private graphFolderNodes(docs: readonly { readonly relPath: string; readonly title: string; readonly docId: string }[]): N1GraphNode[] {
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
        clusterKey: path.split("/")[0] ?? path,
        pendingCheck: false,
        tags: [],
        readerRef: firstDoc ? `doc:${firstDoc.docId}` : `folder:${path}`,
      } satisfies N1GraphNode;
    });
  }

  async getKnowledgeGraph(): Promise<N1KnowledgeGraphPayload> {
    const docs = this.listDocs();
    const memories = this.listMemories();
    const functions = this.listFunctions();
    const raw = this.graphRaw();
    const docMeta = this.docNodeMap(raw);
    const aiMeta = this.aiNodeMap(raw);
    const nodes: N1GraphNode[] = [];

    for (const doc of docs) {
      const meta = docMeta.get(doc.docId) ?? { hop: 1 as const, groupKey: doc.category || directoryOf(doc.relPath), tags: asStringArray(doc.tags) };
      const detail = unwrap(this.engine.getVaultDocDetail(doc.docId));
      nodes.push({
        id: `doc:${doc.docId}`,
        side: "knowledge",
        kind: "doc",
        title: safe(doc.title, 120),
        subtitle: safe(doc.category || doc.relPath, 120),
        preview: safe(cleanPreviewText(detail.body || doc.analysisSummary || doc.title, doc.title)),
        layer: meta.hop,
        clusterKey: meta.groupKey || directoryOf(doc.relPath),
        pendingCheck: false,
        tags: [...new Set([...asStringArray(doc.tags), ...meta.tags])],
        readerRef: `doc:${doc.docId}`,
      });
    }
    nodes.push(...this.graphFolderNodes(docs));

    for (const memory of memories) {
      const meta = aiMeta.get(memory.entryId) ?? { hop: 1 as const, groupKey: `${memory.scopeKind}:${memory.scopeId}`, tags: [...memory.tags], pending: ["pending", "proposed", "review"].includes(memory.status) };
      nodes.push({
        id: `memory:${memory.entryId}`,
        side: "memory",
        kind: "memory",
        title: safe(memory.title, 120),
        subtitle: safe(`${kindLabel(memory.kind)} · ${memory.scopeDisplayName}`, 120),
        preview: safe(memory.body),
        layer: meta.hop,
        clusterKey: meta.groupKey,
        pendingCheck: meta.pending,
        tags: [...new Set([...asStringArray(memory.tags), kindLabel(memory.kind)])],
        readerRef: `mem:${memory.entryId}`,
      });
    }
    for (const proposal of this.listPendingAdmissionProposals()) {
      nodes.push({
        id: `proposal:${proposal.proposalId}`,
        side: "memory",
        kind: "memory",
        title: safe(proposal.title, 120),
        subtitle: "摘录 · 待核对",
        preview: cleanPreviewText(proposal.body, proposal.title),
        layer: 1,
        clusterKey: proposal.scopeId || "admission:pending",
        pendingCheck: true,
        tags: ["待核对", ...(proposal.tags ?? [])],
        readerRef: `adm:${proposal.proposalId}`,
      });
    }
    for (const skill of functions) {
      const meta = aiMeta.get(skill.functionId) ?? { hop: 1 as const, groupKey: skill.slug || "职能", tags: [], pending: false };
      nodes.push({
        id: `skill:${skill.functionId}`,
        side: "memory",
        kind: "skill",
        title: safe(skill.name, 120),
        subtitle: safe(`${skill.level} · ${skill.status}`, 120),
        preview: safe(skill.summary),
        layer: meta.hop,
        clusterKey: meta.groupKey,
        pendingCheck: false,
        tags: [skill.level, skill.status],
        readerRef: `skill:${skill.functionId}`,
      });
    }

    const edges: N1GraphEdge[] = [];
    for (const edge of raw.human.edges) {
      edges.push({ id: `knowledge:${edge.id}`, side: "knowledge", from: `doc:${edge.from}`, to: `doc:${edge.to}` });
    }
    for (const edge of raw.ai.edges) {
      const kindFor = (id: string): string => {
        if (functions.some((fn) => fn.functionId === id)) return "skill";
        return "memory";
      };
      edges.push({
        id: `memory:${edge.id}`,
        side: "memory",
        from: `${kindFor(edge.from)}:${edge.from}`,
        to: `${kindFor(edge.to)}:${edge.to}`,
      });
    }
    for (const folder of nodes.filter((node) => node.kind === "folder")) {
      const folderPath = folder.id.slice("folder:".length);
      for (const doc of docs.filter((item) => item.relPath.replace(/\\/g, "/").startsWith(`${folderPath}/`))) {
        edges.push({ id: `folder:${folderPath}:${doc.docId}`, side: "knowledge", from: folder.id, to: `doc:${doc.docId}` });
      }
    }

    const nodeIds = new Set(nodes.map((node) => node.id));
    const connectedEdges = edges.filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to));
    return {
      knowledgeCount: { docs: raw.stats.humanTotalDocs || docs.length, links: raw.stats.humanTotalLinks || raw.human.edges.length },
      memoryCount: { memories: raw.stats.aiTotalMemories || memories.length, skills: raw.stats.aiTotalFunctions || functions.length },
      nodes,
      edges: connectedEdges,
    };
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

  private async docItem(docId: string): Promise<N1ReaderItem> {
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
      canEdit: detail.presence !== "missing",
    };
  }

  private memoryItem(memoryId: string): N1ReaderItem {
    const memory = unwrap(this.engine.getMemoryDetail(memoryId));
    const refs = memory.sourceRefs.map(parseSourceRef).filter((ref): ref is { kind: string; id: string } => ref !== null);
    const relatedIds = refs.map((ref) => `${ref.kind === "vault_doc" || ref.kind === "doc" ? "doc" : ref.kind === "memory" || ref.kind === "mem" ? "mem" : ref.kind}:${ref.id}`);
    return {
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
    };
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

  async listReaderItems(input: N1KnowledgeFilter & { side?: ReaderSide; directory?: string } = {}): Promise<N1ReaderItem[]> {
    const query = clean(input.query).toLowerCase();
    const directory = clean(input.directory);
    if (input.category || input.scopeKind || input.status || input.tag) {
      const { items } = await this.getKnowledgeTree(input);
      const selected = items.filter(i => (!input.side || (i.id.startsWith('doc:') ? 'knowledge' : 'memory') === input.side)
        && (!directory || i.directory === directory || i.directory.startsWith(`${directory}/`)));
      return Promise.all(selected.map(i => this.getReaderItem(i.id)));
    }
    const items: N1ReaderItem[] = [];
    if (!input.side || input.side === "knowledge") {
      const docs = this.listDocs(input.query);
      for (const doc of docs) items.push(await this.docItem(doc.docId));
      for (const folder of folderPathSet(docs.map((doc) => doc.relPath))) items.push(await this.folderItem(folder));
    }
    if (!input.side || input.side === "memory") {
      const memIds = new Set<string>();
      for (const memory of this.listMemories()) { memIds.add(memory.entryId); items.push(this.memoryItem(memory.entryId)); }
      for (const proposal of this.listPendingAdmissionProposals()) {
        if (!memIds.has(proposal.proposalId)) items.push(this.proposalItem(proposal.proposalId));
      }
      for (const skill of this.listFunctions()) items.push(this.skillItem(skill.functionId));
    }
    return items.filter((item) => {
      if (directory && item.directory !== directory && !item.directory.startsWith(`${directory}/`)) return false;
      if (!query) return true;
      return [item.title, item.category, item.directory, item.bodyMarkdown, ...item.tags].join(" ").toLowerCase().includes(query);
    });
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

  async getReaderItem(id: string): Promise<N1ReaderItem> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix === "proposal" || prefix === "adm") return this.proposalItem(rawId);
    if (prefix === "doc") return this.docItem(rawId);
    if (prefix === "folder") return this.folderItem(rawId);
    if (prefix === "mem" || prefix === "memory") return this.memoryItem(rawId);
    if (prefix === "skill") return this.skillItem(rawId);
    throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到这条查阅记录", 404);
  }

  async getItemProvenance(id: string): Promise<{ title: string; body: string }> {
    const { prefix, id: rawId } = splitReaderId(id);
    if (prefix === "folder") {
      const folders = folderPathSet(this.listDocs(undefined, 2000).map((doc) => doc.relPath));
      if (!folders.includes(rawId)) throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到该知识库目录", 404);
      return { title: "目录来源", body: `真实知识库目录：${rawId}` };
    }
    if (prefix === "skill") {
      try {
        const item = this.skillItem(rawId);
        if (item.id !== `skill:${rawId}`) throw new Error("function id mismatch");
      } catch {
        throw new N1KnowledgeError("READER_ITEM_NOT_FOUND", "找不到该职能来源", 404);
      }
      return { title: "职能来源", body: "该职能来自真实职能表与版本记录。" };
    }
    const kind = prefix === "doc" ? "vault_doc" : "memory";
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
    const lines = [humanExcerpt(graph.root.title, 160), humanExcerpt(graph.root.excerpt, 600)].filter(Boolean);
    for (const edge of [...graph.hop1, ...graph.hop2]) {
      const relName = relLabels[String(edge.rel)] ?? "相关记录";
      const excerpt = humanExcerpt(edge.node.excerpt, 240);
      const nodeTitle = humanExcerpt(String(edge.node.title ?? ""), 160);
      lines.push(`- ${relName} · ${nodeTitle}${excerpt && excerpt !== nodeTitle ? `：${excerpt}` : ""}`);
    }
    return { title: `来源：${safe(graph.root.title, 120)}`, body: readCorpusTextSafe(lines.join("\n")) };
  }

  async excerptToMemory(input: { sourceId: string; text: string; title?: string }): Promise<{ memoryId: string }> {
    const text = clean(input.text);
    if (!text) throw new N1KnowledgeError("INVALID_EXCERPT", "摘录内容不能为空", 400);
    const source = await this.getReaderItem(input.sourceId);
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
    if ((expectedBase.version !== undefined && expectedBase.version !== current.currentVersion)
      || (expectedBase.sha256 !== undefined && expectedBase.sha256 !== current.contentSha256)) conflict();
    unwrap(this.engine.updateVaultDocContent(
      rawId,
      { baseSha256: expectedBase.sha256 ?? current.contentSha256, content: bodyMarkdown, mode: "body" },
      actorId,
      { actorKind: attribution?.actorKind ?? "human", attribution: attribution?.attribution },
    ));
    return this.docItem(rawId);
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
