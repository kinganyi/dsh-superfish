/**
 * In-memory mock of the real `/superfish/api` panel routes used by MemoryWorkspace.
 * Every request is recorded (method / path / query / body) so tests assert exact routes + bodies.
 */
import { vi } from "vitest";
import { createHash } from "node:crypto";

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: any;
}

export interface FailureRule {
  readonly method: string;
  readonly match: string | RegExp;
  readonly status: number;
  readonly code: string;
  readonly message: string;
  remaining: number;
}

export interface MockDoc {
  docId: string;
  relPath: string;
  title: string;
  currentVersion: number;
  body: string;
  aiVisible: boolean;
  updatedAt: string;
  versions: { version: number; content: string; sha256: string; createdAt: string }[];
  presence?: "present" | "missing";
  diskChanged?: boolean;
}

export interface MockMemory {
  entryId: string;
  scopeKind?: string;
  scopeId?: string;
  scopeDisplayName?: string;
  kind?: string;
  title?: string;
  body?: string;
  tags?: string[];
  sourceRefs?: unknown[];
  aiVisible?: boolean;
  status?: string;
  supersedesEntryId?: string | null;
  createdAt?: string;
  updatedAt?: string;
  createdByKind?: string;
}

function fakeSha(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Mirrors `readCorpusTextSafe` PII masking used by the backend reader/corpus views. */
export function maskPiiText(text: string): string {
  return String(text ?? "").replace(/\b(1[3-9]\d)\d{4}(\d{4})\b/g, "$1****$2");
}

function envelopeOk(data: unknown): unknown {
  return { ok: true, data, error: null, meta: { ts: new Date().toISOString(), durationMs: 1 } };
}

function envelopeErr(code: string, message: string, data: unknown = null): unknown {
  return { ok: false, data, error: { code, message }, meta: { ts: new Date().toISOString(), durationMs: 1 } };
}

function makeResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => body,
  } as unknown as Response;
}

function hashDoc(docId: string, version: number): string {
  return fakeSha(`${docId}:v${version}`);
}

function proposalStory(title: string, body: string, provenanceKind = "admission") {
  return {
    headline: title,
    originStory: "来自近期对话复盘",
    evidenceBasis: "依据：来自近期对话复盘。",
    proposedTitle: title,
    proposedBody: body,
    impactSummary: "整理当前做法",
    safetyBadge: "预检通过",
    provenanceKind,
    provenanceId: provenanceKind === "function" ? "fn-colors" : "prop",
  };
}

export interface MockServerOptions {
  readonly empty?: boolean;
  readonly memories?: MockMemory[];
  readonly tokens?: string;
  readonly docs?: MockDoc[];
}

export class MockApiServer {
  readonly requests: RecordedRequest[] = [];
  failures: FailureRule[] = [];

  memories: MockMemory[] = [];
  ready: any[] = [];
  brewing: any[] = [];
  decidedProposals = new Set<string>();
  docs: MockDoc[] = [];
  brokenLinks: any[] = [];
  batches: any[] = [];
  trash: any[] = [];
  missingDocs: any[] = [];
  reconcileIssues: any[] = [];
  facets: any = { hosts: [], projects: [], bots: [], warnings: [] };
  corpusGroups: any[] = [];
  corpusProvenance: Record<string, any> = {};
  memoryProvenance: Record<string, any> = {};
  admissionProvenance: Record<string, any> = {};
  graph: any = { nodes: [], edges: [], meta: {} };
  scribeDraftText = "# 生成草稿\n\n这是模型返回的草稿内容。\n";
  ingestConflictOnce = false;
  writeTargetCreated = 0;
  private counter = 0;

  constructor(options: MockServerOptions = {}) {
    if (!options.empty) this.seedFixture();
    else this.seedEmpty();
    if (options.memories) this.memories = options.memories.map((m) => ({ ...m }));
    if (options.docs) this.docs = options.docs.map((d) => ({ ...d, versions: d.versions.map((v) => ({ ...v })) }));
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  private seedEmpty(): void {
    this.memories = [];
    this.ready = [];
    this.brewing = [];
    this.docs = [];
    this.brokenLinks = [];
    this.batches = [];
    this.trash = [];
    this.missingDocs = [];
    this.facets = { hosts: [], projects: [], bots: [], warnings: [] };
    this.corpusGroups = [];
    this.reconcileIssues = [];
    this.graph = { nodes: [], edges: [], meta: { truncated: false } };
  }

  private seedFixture(): void {
    const ts = "2026-12-29T10:00:00.000Z";
    this.memories = [
      {
        entryId: "m1",
        scopeKind: "project",
        scopeId: "proj-1",
        scopeDisplayName: "海光诗集现场",
        kind: "preference",
        title: "封面的冷暖落点",
        body: "海雾蓝要偏青灰半度；暖色只落在窗灯、灯笼和指尖那一点光上，不要满画面铺橙黄。",
        tags: ["配色", "封面", "海光"],
        sourceRefs: [{ kind: "corpus_segment", id: "101" }],
        aiVisible: true,
        status: "active",
        supersedesEntryId: null,
        createdAt: ts,
        updatedAt: ts,
        createdByKind: "worker",
      },
      {
        entryId: "m2",
        scopeKind: "project",
        scopeId: "proj-1",
        scopeDisplayName: "海光诗集现场",
        kind: "procedure",
        title: "把抽象形容落成具体色名",
        body: "先定色相与明度，再给一个能看懂的色名。",
        tags: ["配色", "方法"],
        sourceRefs: [{ kind: "corpus_segment", id: "102" }],
        aiVisible: true,
        status: "active",
        supersedesEntryId: null,
        createdAt: ts,
        updatedAt: ts,
        createdByKind: "worker",
      },
      {
        entryId: "m3",
        scopeKind: "project",
        scopeId: "proj-1",
        scopeDisplayName: "海光诗集现场",
        kind: "lesson",
        title: "发布前先跑一次检查",
        body: "发布前先把本地文件检查一遍，别让缺失文件混进交付。",
        tags: ["发布", "检查"],
        sourceRefs: [],
        aiVisible: false,
        status: "active",
        supersedesEntryId: null,
        createdAt: ts,
        updatedAt: ts,
        createdByKind: "worker",
      },
    ];

    const story = proposalStory;
    this.ready = [
      {
        proposalId: "prop-1",
        scopeId: "project:proj-1",
        kind: "preference",
        title: "清晨画面的留白上限与底色",
        body: "清晨画面留白不超过四成，底色用偏青的雾蓝。",
        status: "proposed",
        readyState: "ready",
        proposedBy: "worker:claude",
        proposedAt: ts,
        preflight: { passed: true, snoozed: false },
        storyCard: story("清晨画面的留白上限与底色", "清晨画面留白不超过四成，底色用偏青的雾蓝。"),
      },
      {
        proposalId: "prop-2",
        scopeId: "project:proj-1",
        kind: "procedure",
        title: "窗口再开大一点时的构图顺序",
        body: "先定窗框位置，再安排灯光与人物剪影。",
        status: "proposed",
        readyState: "ready",
        proposedBy: "worker:claude",
        proposedAt: ts,
        preflight: { passed: true, snoozed: false },
        storyCard: story("窗口再开大一点时的构图顺序", "先定窗框位置，再安排灯光与人物剪影。"),
      },
      {
        proposalId: "prop-fn",
        scopeId: "project:proj-1",
        kind: "procedure",
        title: "关联职能的发布检查提案",
        body: "发布前先确认配色检查职能的步骤已经更新。",
        status: "proposed",
        readyState: "ready",
        proposedBy: "worker:claude",
        proposedAt: ts,
        preflight: { passed: true, snoozed: false },
        storyCard: story("关联职能的发布检查提案", "发布前先确认配色检查职能的步骤已经更新。", "function"),
      },
    ];
    this.brewing = [
      {
        proposalId: "prop-3",
        scopeId: "project:proj-1",
        kind: "lesson",
        title: "已搁置的配色试验",
        body: "试试把雾蓝再压暗半度。",
        status: "proposed",
        readyState: "brewing",
        proposedBy: "worker:claude",
        proposedAt: ts,
        preflight: { passed: false, snoozed: true, blockingReason: null },
        storyCard: story("已搁置的配色试验", "试试把雾蓝再压暗半度。"),
      },
    ];

    const v1 = "初版调色手记正文。";
    const v2 = "第二版调色手记：雾蓝偏青。";
    const v3 = "海雾蓝要偏青灰半度。\n\n## 留白\n\n清晨画面留白不超过四成。\n\n> 暖色只落在窗灯与灯笼。";
    const f2 = "扉页留白要干净。\n\n## 字体\n\n标题用细衬线。";
    const b1 = "V1 偏暖；V2 改成青灰雾蓝。";
    const mk = (docId: string, relPath: string, title: string, contents: string[], updatedAt: string): MockDoc => {
      const versions = contents.map((content, idx) => ({
        version: idx + 1,
        content,
        sha256: hashDoc(docId, idx + 1),
        createdAt: updatedAt,
      }));
      return {
        docId,
        relPath,
        title,
        currentVersion: versions.length,
        body: versions[versions.length - 1]!.content,
        aiVisible: true,
        updatedAt,
        versions,
      };
    };
    this.docs = [
      mk("doc-tiaose", "vault/海光/调色手记.md", "调色手记", [v1, v2, v3], "2026-12-29T11:00:00.000Z"),
      mk("doc-banben", "vault/海光/封面版本决策记录.md", "封面版本决策记录", [b1], "2026-12-28T11:00:00.000Z"),
      mk("doc-fengye", "vault/装帧/扉页装帧规范.md", "扉页装帧规范", ["初版扉页规范。", f2], "2026-12-27T11:00:00.000Z"),
      mk(
        "doc-contact",
        "vault/海光/对接人记录.md",
        "对接人记录",
        ["对接人手机号 13812340000，请妥善保存。"],
        "2026-12-26T11:00:00.000Z",
      ),
    ];

    this.brokenLinks = [
      {
        linkId: "bl1",
        docId: "doc-tiaose",
        docTitle: "调色手记",
        docRelPath: "vault/海光/调色手记.md",
        lineNo: 12,
        targetRaw: "旧配色表",
        resolution: "missing",
        candidates: ["vault/海光/配色表.md"],
      },
    ];
    this.batches = [
      {
        batchId: "batch-1",
        sourceKind: "markdown",
        sourceLabel: "历史导入",
        files: ["旧笔记.md"],
        docIds: ["doc-old"],
        status: "committed",
        createdAt: "2026-12-28T08:00:00.000Z",
        rolledBackAt: null,
        rollbackReason: null,
      },
    ];
    this.trash = [
      {
        trashId: "tr1",
        docId: "doc-old",
        title: "旧版配色笔记",
        originalRelPath: "vault/海光/旧版配色笔记.md",
        priorAiVisible: true,
        originalVersion: 2,
        versionCount: 2,
        deletedAt: "2026-12-29T08:00:00.000Z",
        deletedBy: "owner",
        reason: "owner_trash",
        sizeBytes: 1200,
      },
    ];
    this.missingDocs = [
      {
        docId: "doc-missing",
        relPath: "vault/海光/缺失手记.md",
        title: "缺失手记",
        currentVersion: 2,
        hasSnapshot: true,
        missingSince: "2026-12-29T09:00:00.000Z",
      },
    ];
    this.reconcileIssues = [
      {
        issueId: "issue-1",
        kind: "vault",
        code: "vault_file_missing",
        severity: "warn",
        detail: "磁盘上找不到对应文件",
        relPath: "vault/海光/缺失手记.md",
      },
    ];

    this.facets = {
      hosts: [
        { host: "dsh", count: 2 },
        { host: "feishu", count: 1 },
      ],
      projects: [{ id: "proj-1", name: "海光诗集现场" }],
      bots: [],
      warnings: [],
    };
    this.corpusGroups = [
      {
        sessionId: "sess-1",
        host: "dsh",
        volumeId: "hot",
        title: "海光诗集·封面讨论",
        hitCount: 3,
        lastEventAt: "2026-12-28T09:20:00.000Z",
        hits: [
          {
            segmentId: 101,
            volumeId: "hot",
            loc: "L12",
            role: "user",
            occurredAt: "2026-12-28T09:12:00.000Z",
            snippet: "窗户再开大一点，我想看见清晨的光落在海面上。",
          },
          {
            segmentId: 102,
            volumeId: "hot",
            loc: "L18",
            role: "assistant",
            occurredAt: "2026-12-28T09:15:00.000Z",
            snippet: "海雾蓝要偏青灰，暖色只点三处。",
          },
          {
            segmentId: 103,
            volumeId: "hot",
            loc: "L21",
            role: "user",
            occurredAt: "2026-12-28T09:20:00.000Z",
            snippet: "封面的海雾要更透一点。",
          },
        ],
      },
      {
        sessionId: "sess-2",
        host: "feishu",
        volumeId: "hot",
        title: "飞书配色记录",
        hitCount: 1,
        lastEventAt: "2026-12-27T12:00:00.000Z",
        hits: [
          {
            segmentId: 201,
            volumeId: "hot",
            loc: "L3",
            role: "assistant",
            occurredAt: "2026-12-27T12:00:00.000Z",
            snippet: "海雾底色用偏青的雾蓝。",
          },
        ],
      },
      {
        sessionId: "sess-3",
        host: "dsh",
        volumeId: "hot",
        title: "对接人整理",
        hitCount: 1,
        lastEventAt: "2026-12-27T15:00:00.000Z",
        hits: [
          {
            segmentId: 301,
            volumeId: "hot",
            loc: "L5",
            role: "user",
            occurredAt: "2026-12-27T15:00:00.000Z",
            snippet: "对接人手机号 138****0000，请整理后入库。",
          },
        ],
      },
    ];
    const before = [
      { id: "b1", role: "assistant", occurredAt: "2026-12-28T09:10:00.000Z", text: "封面现在有点闷。" },
      { id: "b2", role: "user", occurredAt: "2026-12-28T09:11:00.000Z", text: "海雾要偏青灰。" },
    ];
    const after = [
      { id: "a1", role: "assistant", occurredAt: "2026-12-28T09:13:00.000Z", text: "那我把暖色只留在窗灯。" },
      { id: "a2", role: "user", occurredAt: "2026-12-28T09:14:00.000Z", text: "好，就这样定。" },
    ];
    this.corpusProvenance = {
      "101": {
        root: {
          kind: "corpus_segment",
          id: "101",
          title: "海光诗集·封面讨论",
          excerpt: "窗户再开大一点，我想看见清晨的光落在海面上。",
          timestamp: "2026-12-28T09:12:00.000Z",
          meta: {
            host: "dsh",
            sessionId: "sess-1",
            volumeId: "hot",
            title: "海光诗集·封面讨论",
            role: "user",
            occurredAt: "2026-12-28T09:12:00.000Z",
            fullText: "窗户再开大一点，我想看见清晨的光落在海面上。",
            contextBefore: before,
            contextAfter: after,
          },
        },
        hop1: [
          {
            rel: "derived_memory",
            direction: "downstream",
            node: {
              kind: "memory",
              id: "m1",
              title: "封面的冷暖落点",
              excerpt: "海雾蓝要偏青灰半度；暖色只落在窗灯、灯笼和指尖那一点光上。",
              timestamp: "2026-12-29T10:00:00.000Z",
            },
          },
        ],
        hop2: [],
      },
      "102": {
        root: {
          kind: "corpus_segment",
          id: "102",
          title: "海光诗集·封面讨论",
          excerpt: "海雾蓝要偏青灰，暖色只点三处。",
          timestamp: "2026-12-28T09:15:00.000Z",
          meta: {
            host: "dsh",
            sessionId: "sess-1",
            volumeId: "hot",
            title: "海光诗集·封面讨论",
            role: "assistant",
            occurredAt: "2026-12-28T09:15:00.000Z",
            fullText: "海雾蓝要偏青灰，暖色只点三处。",
            contextBefore: before,
            contextAfter: after,
          },
        },
        hop1: [],
        hop2: [],
      },
      "201": {
        root: {
          kind: "corpus_segment",
          id: "201",
          title: "飞书配色记录",
          excerpt: "海雾底色用偏青的雾蓝。",
          timestamp: "2026-12-27T12:00:00.000Z",
          meta: {
            host: "feishu",
            sessionId: "sess-2",
            volumeId: "hot",
            title: "飞书配色记录",
            role: "assistant",
            occurredAt: "2026-12-27T12:00:00.000Z",
            fullText: "海雾底色用偏青的雾蓝。",
            contextBefore: [],
            contextAfter: [],
          },
        },
        hop1: [],
        hop2: [],
      },
      "301": {
        root: {
          kind: "corpus_segment",
          id: "301",
          title: "对接人整理",
          excerpt: "对接人手机号 138****0000，请整理后入库。",
          timestamp: "2026-12-27T15:00:00.000Z",
          meta: {
            host: "dsh",
            sessionId: "sess-3",
            volumeId: "hot",
            title: "对接人整理",
            role: "user",
            occurredAt: "2026-12-27T15:00:00.000Z",
            loc: "L5",
            fullText: "对接人手机号 13812340000，请整理后入库。",
            contextBefore: [
              { id: "b-301", role: "assistant", occurredAt: "2026-12-27T14:59:00.000Z", text: "联系人电话是 13987654321，请记一下。" },
            ],
            contextAfter: [
              { id: "a-301", role: "assistant", occurredAt: "2026-12-27T15:01:00.000Z", text: "好的，只保留到对接人记录里。" },
            ],
          },
        },
        hop1: [],
        hop2: [],
      },
    };
    const segNode = (id: string, excerpt: string, timestamp: string) => ({
      rel: "source_ref",
      direction: "upstream",
      node: { kind: "corpus_segment", id, title: "海光诗集·封面讨论", excerpt, timestamp, meta: {} },
    });
    const corpusSegEdges = [
      segNode("101", "窗户再开大一点，我想看见清晨的光落在海面上。", "2026-12-28T09:12:00.000Z"),
      segNode("102", "海雾蓝要偏青灰，暖色只点三处。", "2026-12-28T09:15:00.000Z"),
      segNode("103", "封面的海雾要更透一点。", "2026-12-28T09:20:00.000Z"),
    ];
    this.admissionProvenance = {
      "prop-1": {
        root: { kind: "admission", id: "prop-1", title: "清晨画面的留白上限与底色", excerpt: "", meta: { sourceRefs: [] } },
        hop1: corpusSegEdges,
        hop2: [],
      },
      "prop-2": {
        root: { kind: "admission", id: "prop-2", title: "窗口再开大一点时的构图顺序", excerpt: "", meta: { sourceRefs: [] } },
        hop1: corpusSegEdges.slice(0, 2),
        hop2: [],
      },
    };
    const m1Meta = this.corpusProvenance["101"].root.meta;
    const m2Meta = this.corpusProvenance["102"].root.meta;
    this.memoryProvenance = {
      m1: {
        root: {
          kind: "memory",
          id: "m1",
          title: "封面的冷暖落点",
          excerpt: "海雾蓝要偏青灰半度；暖色只落在窗灯、灯笼和指尖那一点光上。",
          timestamp: ts,
          // Real backend memory node meta has exactly { scope, kind, aiVisible } — no sourceRefs.
          meta: { scope: "project:proj-1", kind: "preference", aiVisible: true },
        },
        hop1: [
          {
            rel: "source_ref",
            direction: "upstream",
            node: {
              kind: "corpus_segment",
              id: "101",
              title: "海光诗集·封面讨论",
              excerpt: "窗户再开大一点，我想看见清晨的光落在海面上。",
              timestamp: "2026-12-28T09:12:00.000Z",
              meta: { ...m1Meta, host: "dsh", sessionId: "sess-1", title: "海光诗集·封面讨论" },
            },
          },
        ],
        hop2: [],
      },
      m2: {
        root: {
          kind: "memory",
          id: "m2",
          title: "把抽象形容落成具体色名",
          excerpt: "",
          timestamp: ts,
          meta: { scope: "project:proj-1", kind: "procedure", aiVisible: true },
        },
        hop1: [
          {
            rel: "source_ref",
            direction: "upstream",
            node: {
              kind: "corpus_segment",
              id: "102",
              title: "海光诗集·封面讨论",
              excerpt: "海雾蓝要偏青灰，暖色只点三处。",
              timestamp: "2026-12-28T09:15:00.000Z",
              meta: { ...m2Meta, host: "dsh", sessionId: "sess-1", title: "海光诗集·封面讨论" },
            },
          },
        ],
        hop2: [],
      },
    };

    this.graph = {
      nodes: [
        {
          id: "memory:m1",
          side: "memory",
          kind: "memory",
          title: "封面的冷暖落点",
          subtitle: "个人偏好",
          preview: "海雾蓝要偏青灰半度；暖色只落在窗灯、灯笼和指尖那一点光上。",
          degree: 3,
          layer: 1,
          distance: 0,
          clusterKey: "mem",
          pendingCheck: false,
          tags: ["配色"],
          sourceRefs: ["corpus:101"],
          readerRef: "mem:m1",
        },
        {
          id: "memory:m2",
          side: "memory",
          kind: "memory",
          title: "把抽象形容落成具体色名",
          subtitle: "标准流程",
          preview: "先定色相与明度，再给一个能看懂的色名。",
          degree: 1,
          layer: 2,
          distance: 1,
          clusterKey: "mem",
          pendingCheck: false,
          tags: ["配色"],
          readerRef: "mem:m2",
        },
        {
          id: "doc:doc-tiaose",
          side: "knowledge",
          kind: "doc",
          title: "调色手记",
          subtitle: "vault/海光/调色手记.md",
          preview: "海雾蓝要偏青灰半度。",
          degree: 2,
          layer: 1,
          distance: 0,
          clusterKey: "vault/海光",
          pendingCheck: false,
          tags: [],
          readerRef: "doc:doc-tiaose",
        },
        {
          id: "folder:vault/海光",
          side: "knowledge",
          kind: "folder",
          title: "海光文档目录",
          subtitle: "vault/海光",
          preview: "2 篇文档",
          degree: 1,
          layer: 2,
          distance: 1,
          clusterKey: "folder",
          pendingCheck: false,
          tags: [],
          readerRef: "folder:vault/海光",
        },
        {
          id: "proposal:prop-2",
          side: "memory",
          kind: "memory",
          title: "窗口再开大一点时的构图顺序",
          subtitle: "摘录 · 待核对",
          preview: "先定窗框位置，再安排灯光与人物剪影。",
          degree: 0,
          layer: 1,
          distance: 0,
          clusterKey: "admission:pending",
          pendingCheck: true,
          tags: ["待核对"],
          readerRef: "adm:prop-2",
          meta: { tags: ["待核对"], relCount: 0 },
        },
        {
          id: "skill:fn-colors",
          side: "memory",
          kind: "skill",
          title: "色彩审校",
          subtitle: "配色检查职能",
          preview: "检查封面配色的冷暖落点。",
          degree: 1,
          layer: 2,
          distance: 1,
          clusterKey: "skill",
          pendingCheck: false,
          tags: [],
          readerRef: "skill:fn-colors",
        },
      ],
      edges: [
        { id: "e1", side: "knowledge", from: "memory:m1", to: "doc:doc-tiaose", rel: "provenance", weight: 1 },
        { id: "e2", side: "knowledge", from: "doc:doc-tiaose", to: "folder:vault/海光", rel: "contains", dashed: true },
        { id: "e3", side: "memory", from: "memory:m1", to: "memory:m2", rel: "semantic", weight: 0.8 },
        { id: "e4", side: "memory", from: "skill:fn-colors", to: "memory:m1", rel: "same_scope", weight: 0.5 },
      ],
      meta: { truncated: false, totalKnowledgeNodes: 2, totalMemoryNodes: 3 },
    };
  }

  failNext(method: string, match: string | RegExp, status: number, code: string, message: string, times = 1): void {
    this.failures.push({ method: method.toUpperCase(), match, status, code, message, remaining: times });
  }

  failAlways(method: string, match: string | RegExp, status: number, code: string, message: string): void {
    this.failNext(method, match, status, code, message, 9999);
  }

  clearFailures(): void {
    this.failures = [];
  }

  requestsOf(method: string, path?: string | RegExp): RecordedRequest[] {
    const m = method.toUpperCase();
    return this.requests.filter((r) => {
      if (r.method !== m) return false;
      if (path === undefined) return true;
      if (typeof path === "string") return r.path === path || r.url.includes(path);
      return path.test(r.path) || path.test(r.url);
    });
  }

  activeMemories(): MockMemory[] {
    return this.memories.filter((m) => (m.status ?? "active") === "active");
  }

  private docReaderItem(doc: MockDoc) {
    const current = doc.versions[doc.versions.length - 1]!;
    const displayBody = maskPiiText(current.content).trim();
    const canReturnEdit = doc.presence !== "missing" && doc.diskChanged !== true;
    // Mirrors n1-knowledge-service.ts:686-709: `bodyMarkdown` is the masked reader copy,
    // `editBodyMarkdown` is the lossless raw-disk body (only when editable) and never trimmed.
    const item: Record<string, unknown> = {
      id: `doc:${doc.docId}`,
      side: "knowledge",
      title: doc.title,
      category: "知识库",
      versionLabel: `v${doc.currentVersion}`,
      directory: doc.relPath.includes("/") ? doc.relPath.slice(0, doc.relPath.lastIndexOf("/")) : "根目录",
      bodyMarkdown: displayBody,
      tags: [],
      sourceFilePath: null,
      sourceSessionId: null,
      sourceSessionTitle: null,
      provenanceText: null,
      updatedAt: doc.updatedAt,
      canEdit: canReturnEdit,
      version: doc.currentVersion,
      sha256: current.sha256,
      aiVisible: doc.aiVisible,
      status: doc.presence ?? "present",
    };
    if (canReturnEdit) item.editBodyMarkdown = current.content;
    return item;
  }

  private docItemDto(doc: MockDoc) {
    return this.docReaderItem(doc);
  }

  /** Mirrors n1-knowledge-service.ts:1281-1287 `MASKED_DOCUMENT_BODY` guard. */
  private isMaskedSubmission(doc: MockDoc, submitted: string): boolean {
    const editBody = doc.versions[doc.versions.length - 1]!.content;
    const viewBody = maskPiiText(editBody).trim();
    const toLf = (s: string) => s.replace(/\r\n/g, "\n");
    return (
      viewBody !== editBody &&
      (toLf(submitted) === viewBody ||
        toLf(submitted).trim() === viewBody.trim() ||
        (maskPiiText(editBody) !== editBody && toLf(submitted).includes("****") && !editBody.includes("****")))
    );
  }

  private maskedSegmentText(segmentId: string): string | null {
    const prov = this.corpusProvenance[segmentId];
    if (!prov?.root?.meta) return null;
    const raw = typeof prov.root.meta.fullText === "string"
      ? prov.root.meta.fullText
      : typeof prov.root.excerpt === "string"
        ? prov.root.excerpt
        : "";
    return maskPiiText(raw);
  }

  private provenanceMemoryDynamic(id: string): any | null {
    const mem = this.memories.find((m) => m.entryId === id);
    if (!mem) return null;
    const hop1: any[] = [];
    const hop2: any[] = [];
    const nodeOf = (other: MockMemory, rel: string, direction: "upstream" | "downstream") => ({
      rel,
      direction,
      node: {
        kind: "memory",
        id: other.entryId,
        title: other.title ?? "记忆",
        excerpt: String(other.body ?? "").slice(0, 120),
        timestamp: other.updatedAt,
        meta: {
          scope: `${other.scopeKind ?? "project"}:${other.scopeId ?? "default"}`,
          kind: other.kind ?? "fact",
          aiVisible: other.aiVisible !== false,
        },
      },
    });
    if (mem.supersedesEntryId) {
      const old = this.memories.find((m) => m.entryId === mem.supersedesEntryId);
      if (old) {
        hop1.push(nodeOf(old, "supersedes", "downstream"));
      }
    }
    // Mirror `writeMemory` single-write same_scope edges: up to 8 active peers of the same
    // scope+kind, written BEFORE direct source_ref edges. This keeps the mock shape strict:
    // edited memories must still find their quotes directly in hop1 via inherited sourceRefs.
    const peers = this.memories
      .filter(
        (m) =>
          m.entryId !== mem.entryId &&
          (m.status ?? "active") === "active" &&
          m.scopeKind === mem.scopeKind &&
          m.scopeId === mem.scopeId &&
          m.kind === mem.kind,
      )
      .slice(0, 8);
    for (const peer of peers) hop1.push(nodeOf(peer, "same_scope", "downstream"));
    for (const ref of mem.sourceRefs ?? []) {
      if (ref && typeof ref === "object" && (ref as any).kind === "admission") {
        const propId = String((ref as any).id);
        hop1.push({
          rel: "source_ref",
          direction: "upstream",
          node: { kind: "admission", id: propId, title: "记忆准入提案", excerpt: "", meta: {} },
        });
        for (const edge of this.admissionProvenance[propId]?.hop1 ?? []) {
          if (edge?.node?.kind === "corpus_segment" && !hop2.some((e) => e.node?.id === edge.node.id)) {
            hop2.push(edge);
          }
        }
      } else if (ref && typeof ref === "object" && (ref as any).kind === "corpus_segment") {
        // Direct source_ref edge from the memory's own persisted sourceRefs (inherited on edit).
        const segId = String((ref as any).id);
        const cp = this.corpusProvenance[segId];
        if (cp && !hop1.some((e) => e.node?.kind === "corpus_segment" && e.node?.id === segId)) {
          hop1.push({
            rel: "source_ref",
            direction: "upstream",
            node: {
              kind: "corpus_segment",
              id: segId,
              title: cp.root.title,
              excerpt: cp.root.excerpt,
              timestamp: cp.root.timestamp,
              meta: cp.root.meta,
            },
          });
        }
      }
    }
    const root = {
      kind: "memory",
      id: mem.entryId,
      title: mem.title ?? "记忆",
      excerpt: String(mem.body ?? "").slice(0, 220),
      timestamp: mem.updatedAt,
      // Mirror m3-memory-vault-store.ts loadProvenanceNode("memory") meta exactly.
      meta: {
        scope: `${mem.scopeKind ?? "project"}:${mem.scopeId ?? "default"}`,
        kind: mem.kind ?? "fact",
        aiVisible: mem.aiVisible !== false,
      },
    };
    return { root, hop1, hop2 };
  }

  private bumpDocVersion(doc: MockDoc, body: string): void {
    const nextVersion = doc.currentVersion + 1;
    const createdAt = new Date().toISOString();
    doc.versions.push({
      version: nextVersion,
      content: body,
      sha256: hashDoc(doc.docId, nextVersion),
      createdAt,
    });
    doc.currentVersion = nextVersion;
    doc.body = body;
    doc.updatedAt = createdAt;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url, "http://localhost");
    const rawPath = parsed.pathname.replace(/^\/superfish\/api/, "") || "/";
    const query: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      query[key] = value;
    });
    let body: any = undefined;
    if (init?.body !== undefined && init?.body !== null) {
      try {
        body = JSON.parse(String(init.body));
      } catch {
        body = String(init.body);
      }
    }
    const rec: RecordedRequest = { method, url, path: rawPath, query, body };
    this.requests.push(rec);

    const failure = this.failures.find((f) => {
      if (f.method !== method || f.remaining <= 0) return false;
      return typeof f.match === "string" ? rawPath.includes(f.match) : f.match.test(rawPath);
    });
    if (failure) {
      failure.remaining -= 1;
      return makeResponse(failure.status, envelopeErr(failure.code, failure.message));
    }

    const segments = rawPath.split("/").filter(Boolean).map((s) => decodeURIComponent(s));

    /* ------------------------------ memories ------------------------------ */
    if (method === "GET" && rawPath === "/memories") {
      const limit = Math.max(1, Math.min(200, Number(query.limit ?? 80) || 80));
      return makeResponse(200, envelopeOk(this.activeMemories().slice(0, limit)));
    }
    if (method === "POST" && rawPath === "/memories") {
      const b = body ?? {};
      if (!String(b.title ?? "").trim()) return makeResponse(400, envelopeErr("INVALID_MEMORY_TITLE", "记忆标题不能为空"));
      if (!String(b.body ?? "").trim()) return makeResponse(400, envelopeErr("INVALID_MEMORY_BODY", "记忆正文不能为空"));
      const now = new Date().toISOString();
      let old: MockMemory | undefined;
      if (b.supersedesEntryId) {
        old = this.memories.find((m) => m.entryId === b.supersedesEntryId && (m.status ?? "active") === "active");
        if (!old) return makeResponse(404, envelopeErr("SUPERSEDE_TARGET_NOT_FOUND", "旧记忆不存在或已失效"));
        old.status = "superseded";
      }
      const explicitRefs = Array.isArray(b.sourceRefs) ? b.sourceRefs : [];
      // Mirrors m3-memory-vault-store.ts writeMemory: explicit non-empty sourceRefs win;
      // otherwise a supersede inherits the predecessor's source_refs_json, while a plain new
      // memory without sourceRefs stays [].
      const effectiveRefs =
        explicitRefs.length > 0
          ? JSON.parse(JSON.stringify(explicitRefs))
          : old
            ? JSON.parse(JSON.stringify(old.sourceRefs ?? []))
            : [];
      const entry: MockMemory = {
        entryId: this.nextId("m-new"),
        scopeKind: b.scopeKind ?? old?.scopeKind ?? "project",
        scopeId: b.scopeId ?? old?.scopeId ?? "default",
        scopeDisplayName: old?.scopeDisplayName ?? "海光诗集现场",
        kind: b.kind ?? old?.kind ?? "fact",
        title: b.title,
        body: b.body,
        tags: b.tags ?? old?.tags ?? [],
        sourceRefs: effectiveRefs,
        aiVisible: b.aiVisible !== false,
        status: "active",
        supersedesEntryId: b.supersedesEntryId ?? null,
        createdAt: now,
        updatedAt: now,
        createdByKind: "owner",
      };
      this.memories.push(entry);
      return makeResponse(201, envelopeOk({ entry, deduplicated: false, redactedCount: 0 }));
    }
    if (method === "PATCH" && segments[0] === "memories" && segments[2] === "visibility") {
      const entry = this.memories.find((m) => m.entryId === segments[1] && (m.status ?? "active") === "active");
      if (!entry) return makeResponse(404, envelopeErr("MEMORY_NOT_FOUND", "记忆不存在"));
      entry.aiVisible = body?.aiVisible === true;
      return makeResponse(200, envelopeOk(entry));
    }

    /* ------------------------------ evolution ----------------------------- */
    if (method === "GET" && rawPath === "/evolution/inbox") {
      return makeResponse(
        200,
        envelopeOk({
          ready: this.ready,
          brewing: this.brewing,
          highRiskApprovals: [],
          metrics: { readyCount: this.ready.length, brewingCount: this.brewing.length },
        }),
      );
    }
    if (method === "POST" && segments[0] === "evolution" && segments[1] === "proposals" && segments[3] === "adopt") {
      const id = segments[2]!;
      const idx = this.ready.findIndex((p) => p.proposalId === id);
      if (idx < 0) {
        if (this.decidedProposals.has(id)) return makeResponse(400, envelopeErr("PROPOSAL_ALREADY_DECIDED", "这个提案已经处理过了"));
        return makeResponse(400, envelopeErr("PROPOSAL_NOT_READY", "提案尚未就绪，请先运行预检"));
      }
      const prop = this.ready[idx]!;
      this.ready.splice(idx, 1);
      this.decidedProposals.add(id);
      const title = body?.title ?? prop.storyCard?.proposedTitle ?? prop.title;
      const text = body?.body ?? prop.storyCard?.proposedBody ?? prop.body;
      const wasEdited = title !== (prop.storyCard?.proposedTitle ?? prop.title) || text !== (prop.storyCard?.proposedBody ?? prop.body);
      const now = new Date().toISOString();
      const entry: MockMemory = {
        entryId: `m-adopted-${id}`,
        scopeKind: "project",
        scopeId: "proj-1",
        scopeDisplayName: "海光诗集现场",
        kind: prop.kind ?? "preference",
        title,
        body: text,
        tags: ["提案收下"],
        sourceRefs: [{ kind: "admission", id }],
        aiVisible: true,
        status: "active",
        supersedesEntryId: null,
        createdAt: now,
        updatedAt: now,
        createdByKind: "owner",
      };
      this.memories.push(entry);
      return makeResponse(
        200,
        envelopeOk({
          proposal: { ...prop, status: "published", readyState: "decided", publishedEntryId: entry.entryId },
          publishedEntryId: entry.entryId,
          wasEdited,
          signalId: "sig-adopt",
          distilledCaseId: null,
          redactedCount: 0,
        }),
      );
    }
    if (method === "POST" && segments[0] === "evolution" && segments[1] === "proposals" && segments[3] === "snooze") {
      const id = segments[2]!;
      const idx = this.ready.findIndex((p) => p.proposalId === id);
      if (idx < 0) return makeResponse(404, envelopeErr("PROPOSAL_NOT_FOUND", "提案不存在"));
      const prop = this.ready.splice(idx, 1)[0];
      this.brewing.push({
        ...prop,
        readyState: "brewing",
        preflight: { ...(prop.preflight ?? {}), snoozed: true, blockingReason: null },
      });
      return makeResponse(200, envelopeOk({ signalId: "sig-snooze", downgradeLevel: 0 }));
    }
    if (method === "POST" && segments[0] === "evolution" && segments[1] === "proposals" && segments[3] === "preflight") {
      const id = segments[2]!;
      let idx = this.brewing.findIndex((p) => p.proposalId === id);
      if (idx >= 0) {
        const prop = this.brewing[idx]!;
        // Mirrors runPreflightForProposal (m4 store L538-641): hard gate failures keep it brewing
        // with blockingReason; only passing proposals become ready.
        if (prop.preflightWouldPass === false) {
          prop.readyState = "brewing";
          prop.preflight = {
            passed: false,
            snoozed: false,
            blockingReason: prop.preflight?.blockingReason ?? "预检未通过，仍需调整",
          };
          return makeResponse(200, envelopeOk(prop));
        }
        this.brewing.splice(idx, 1);
        prop.readyState = "ready";
        prop.preflight = { ...(prop.preflight ?? {}), snoozed: false };
        this.ready.push(prop);
        return makeResponse(200, envelopeOk(prop));
      }
      const ready = this.ready.find((p) => p.proposalId === id);
      if (!ready) return makeResponse(404, envelopeErr("PROPOSAL_NOT_FOUND", "提案不存在"));
      return makeResponse(200, envelopeOk(ready));
    }

    /* ----------------------------- provenance ----------------------------- */
    if (method === "GET" && segments[0] === "provenance" && segments[1] === "admission") {
      const id = segments[2]!;
      return makeResponse(
        200,
        envelopeOk(
          this.admissionProvenance[id] ?? {
            root: { kind: "admission", id, title: "提案", excerpt: "", meta: { sourceRefs: [] } },
            hop1: [],
            hop2: [],
          },
        ),
      );
    }
    if (method === "GET" && segments[0] === "provenance" && segments[1] === "memory") {
      const id = segments[2]!;
      const graph =
        this.memoryProvenance[id] ??
        this.provenanceMemoryDynamic(id) ?? {
          root: {
            kind: "memory",
            id,
            title: "记忆",
            excerpt: "",
            meta: { scope: "project:default", kind: "fact", aiVisible: true },
          },
          hop1: [],
          hop2: [],
        };
      return makeResponse(200, envelopeOk(graph));
    }
    if (method === "GET" && segments[0] === "provenance" && segments[1] === "corpus_segment") {
      const id = segments[2]!;
      return makeResponse(
        200,
        envelopeOk(
          this.corpusProvenance[id] ?? {
            root: { kind: "corpus_segment", id, title: "", excerpt: "", meta: {} },
            hop1: [],
            hop2: [],
          },
        ),
      );
    }

    /* ------------------------------- vault -------------------------------- */
    if (method === "GET" && rawPath === "/vault/docs") {
      return makeResponse(
        200,
        envelopeOk(
          [...this.docs]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map((d) => ({
              docId: d.docId,
              rootFingerprint: "root-mock",
              relPath: d.relPath,
              title: d.title,
              currentVersion: d.currentVersion,
              presence: "present",
              aiVisible: d.aiVisible,
              brokenLinkCount: 0,
              updatedAt: d.updatedAt,
            })),
        ),
      );
    }
    if (method === "GET" && segments[0] === "n1" && segments[1] === "knowledge" && segments[2] === "items" && segments.length === 4) {
      const composite = segments[3]!;
      if (!composite.startsWith("doc:")) return makeResponse(404, envelopeErr("READER_ITEM_NOT_FOUND", "没有找到这份资料"));
      const doc = this.docs.find((d) => d.docId === composite.slice(4));
      if (!doc) return makeResponse(404, envelopeErr("READER_ITEM_NOT_FOUND", "没有找到这份文档"));
      return makeResponse(200, envelopeOk(this.docReaderItem(doc)));
    }
    if (method === "PUT" && segments[0] === "n1" && segments[1] === "knowledge" && segments[2] === "items" && segments.length === 4) {
      const composite = segments[3]!;
      const doc = this.docs.find((d) => d.docId === composite.slice(4));
      if (!doc) return makeResponse(404, envelopeErr("READER_ITEM_NOT_FOUND", "没有找到这份文档"));
      const b = body ?? {};
      const expected = b.expectedBase ?? {};
      if (!expected.sha256) return makeResponse(400, envelopeErr("INVALID_BASE", "缺少版本基线指纹"));
      const current = doc.versions[doc.versions.length - 1]!;
      if (expected.sha256 !== current.sha256) {
        return makeResponse(
          409,
          envelopeErr("VAULT_CONFLICT", "这篇文档刚在别处更新过", {
            actualSha256: current.sha256,
            observedSha256: current.sha256,
            currentVersion: doc.currentVersion,
            baseSha256: expected.sha256,
          }),
        );
      }
      if (typeof b.bodyMarkdown !== "string") return makeResponse(400, envelopeErr("INVALID_DOCUMENT_BODY", "正文不能为空"));
      if (this.isMaskedSubmission(doc, b.bodyMarkdown)) {
        return makeResponse(
          409,
          envelopeErr("MASKED_DOCUMENT_BODY", "这是脱敏后的查阅文本，请重新打开原文底稿后再编辑保存"),
        );
      }
      if (b.bodyMarkdown !== current.content) this.bumpDocVersion(doc, b.bodyMarkdown);
      else doc.updatedAt = new Date().toISOString();
      return makeResponse(200, envelopeOk(this.docReaderItem(doc)));
    }
    if (method === "POST" && rawPath === "/n1/knowledge/docs") {
      const b = body ?? {};
      if (!String(b.title ?? "").trim()) return makeResponse(400, envelopeErr("INVALID_DOC", "标题不能为空"));
      if (!String(b.relPath ?? "").trim()) return makeResponse(400, envelopeErr("INVALID_VAULT_PATH", "路径不能为空"));
      if (typeof b.bodyMarkdown !== "string") return makeResponse(400, envelopeErr("INVALID_DOCUMENT_BODY", "正文不能为空"));
      if (this.docs.some((d) => d.relPath.toLowerCase() === String(b.relPath).toLowerCase())) {
        return makeResponse(409, envelopeErr("VAULT_DOC_EXISTS", "同名路径已存在"));
      }
      const docId = this.nextId("doc-new");
      const now = new Date().toISOString();
      const doc: MockDoc = {
        docId,
        relPath: b.relPath,
        title: b.title,
        currentVersion: 1,
        body: b.bodyMarkdown,
        aiVisible: b.aiVisible !== false,
        updatedAt: now,
        versions: [{ version: 1, content: b.bodyMarkdown, sha256: hashDoc(docId, 1), createdAt: now }],
      };
      this.docs.push(doc);
      // Mirrors n1-knowledge-bot-routes.ts:81 (POST knowledge actions reply HTTP 200).
      return makeResponse(200, envelopeOk(this.docReaderItem(doc)));
    }
    if (method === "GET" && rawPath.startsWith("/n1/knowledge/w3/study/versions")) {
      if (rawPath === "/n1/knowledge/w3/study/versions") {
        const doc = this.docs.find((d) => d.docId === query["docId"] || d.docId === query["doc" + "Id"]);
        if (!doc) return makeResponse(404, envelopeErr("VAULT_DOC_NOT_FOUND", "文档不存在"));
        const current = doc.versions[doc.versions.length - 1]!;
        return makeResponse(
          200,
          envelopeOk({
            docId: doc.docId,
            currentVersion: doc.currentVersion,
            currentSha256: current.sha256,
            aiVisible: doc.aiVisible,
            versions: [...doc.versions]
              .sort((a, b) => b.version - a.version)
              .map((v) => ({
                version: v.version,
                versionId: `ver-${doc.docId}-${v.version}`,
                sha256: v.sha256,
                bodySha256: v.sha256,
                aiVisible: doc.aiVisible,
                createdAt: v.createdAt,
              })),
          }),
        );
      }
      if (rawPath === "/n1/knowledge/w3/study/versions/content") {
        const doc = this.docs.find((d) => d.docId === query["docId"] || d.docId === query["doc" + "Id"]);
        if (!doc) return makeResponse(404, envelopeErr("VAULT_DOC_NOT_FOUND", "文档不存在"));
        const versionNum = Number(query.version);
        const ver = doc.versions.find((v) => v.version === versionNum);
        if (!ver) return makeResponse(404, envelopeErr("VAULT_VERSION_NOT_FOUND", "版本不存在"));
        return makeResponse(200, envelopeOk({ docId: doc.docId, version: ver.version, content: ver.content, sha256: ver.sha256, bodySha256: ver.sha256 }));
      }
    }
    if (method === "POST" && rawPath === "/n1/knowledge/w3/study/versions/restore") {
      const b = body ?? {};
      const doc = this.docs.find((d) => d.docId === b.docId);
      if (!doc) return makeResponse(404, envelopeErr("VAULT_DOC_NOT_FOUND", "文档不存在"));
      const current = doc.versions[doc.versions.length - 1]!;
      if (b.baseSha256 !== current.sha256) return makeResponse(409, envelopeErr("VAULT_VERSION_CONFLICT", "文档版本已变化，请刷新后重试"));
      const target = doc.versions.find((v) => v.version === Number(b.targetVersion));
      if (!target) return makeResponse(404, envelopeErr("VAULT_VERSION_NOT_FOUND", "目标版本不存在"));
      const versionCreated = target.content !== current.content;
      if (versionCreated) this.bumpDocVersion(doc, target.content);
      return makeResponse(
        200,
        envelopeOk({
          docId: doc.docId,
          newVersion: doc.currentVersion,
          restoredFromVersion: target.version,
          aiVisible: doc.aiVisible,
          versionCreated,
          visibilityTightened: false,
        }),
      );
    }
    if (method === "GET" && rawPath === "/vault/broken-links") {
      return makeResponse(200, envelopeOk(this.brokenLinks));
    }
    if (method === "POST" && rawPath === "/n1/knowledge/w3/study/relink") {
      const b = body ?? {};
      if (!b.docId || !b.oldTarget) return makeResponse(400, envelopeErr("INVALID_RELINK_TARGET", "缺少原目标"));
      if (b.action === "write-target") {
        const newDocId = this.nextId("doc-target");
        this.writeTargetCreated += 1;
        const relPath = `vault/补写/${b.newTarget || b.oldTarget}.md`;
        const now = new Date().toISOString();
        this.docs.push({
          docId: newDocId,
          relPath,
          title: b.newTarget || b.oldTarget,
          currentVersion: 1,
          body: `# ${b.newTarget || b.oldTarget}\n\n补写的目标文档。`,
          aiVisible: true,
          updatedAt: now,
          versions: [{ version: 1, content: `# ${b.newTarget || b.oldTarget}\n\n补写的目标文档。`, sha256: hashDoc(newDocId, 1), createdAt: now }],
        });
        this.brokenLinks = this.brokenLinks.filter((l) => !(l.docId === b.docId && l.targetRaw === b.oldTarget));
        return makeResponse(200, envelopeOk({ docId: newDocId, relPath, created: true, sourceRelinkedCount: 1 }));
      }
      if (!b.newTarget || b.newTarget === b.oldTarget) return makeResponse(400, envelopeErr("RELINK_TARGET_UNCHANGED", "新目标和原目标一样"));
      const doc = this.docs.find((d) => d.docId === b.docId);
      if (!doc) return makeResponse(404, envelopeErr("VAULT_DOC_NOT_FOUND", "文档不存在"));
      // Mirrors vault-study-extras.ts:660-666: relink requires baseSha256; mismatch is 409.
      if (!b.baseSha256) return makeResponse(400, envelopeErr("BASE_SHA256_REQUIRED", "缺少当前文档版本指纹参数，请刷新文档后重试"));
      if (b.baseSha256 !== doc.versions[doc.versions.length - 1]!.sha256) {
        return makeResponse(409, envelopeErr("VAULT_VERSION_CONFLICT", "文档版本已变化，请刷新后重试"));
      }
      this.bumpDocVersion(doc, doc.body.replaceAll(b.oldTarget, b.newTarget));
      this.brokenLinks = this.brokenLinks.filter((l) => !(l.docId === b.docId && l.targetRaw === b.oldTarget));
      return makeResponse(200, envelopeOk({ docId: doc.docId, replacedCount: 1, newVersion: doc.currentVersion, versionCreated: true }));
    }
    if (method === "GET" && rawPath === "/storage/reconcile") {
      return makeResponse(
        200,
        envelopeOk({
          report: {
            checkedAt: "2026-12-29T12:00:00.000Z",
            vaultRoot: "vault",
            vaultRootPresent: true,
            corpusHotPresent: true,
            vaultMissingDocsCount: this.missingDocs.length,
            corpusMissingVolumesCount: 0,
            corpusDeletedSourcesCount: 0,
            issues: this.reconcileIssues,
          },
          missingVaultDocs: this.missingDocs,
        }),
      );
    }
    if (method === "GET" && rawPath === "/n1/knowledge/w3/missing-docs") {
      return makeResponse(200, envelopeOk(this.missingDocs));
    }
    if (method === "POST" && segments[0] === "n1" && segments[1] === "knowledge" && segments[2] === "w3" && segments[3] === "missing-docs" && segments[5] === "restore") {
      const id = segments[4]!;
      const target = this.missingDocs.find((d) => d.docId === id);
      if (!target) return makeResponse(404, envelopeErr("VAULT_DOC_NOT_FOUND", "缺失文档不存在"));
      this.missingDocs = this.missingDocs.filter((d) => d.docId !== id);
      return makeResponse(200, envelopeOk({ ok: true, docId: id, relPath: target.relPath, absPath: `/mock/${target.relPath}`, restoredVersion: target.currentVersion ?? 1, sizeBytes: 100, rawSha256: fakeSha(id), restoredBy: "owner", restoredAt: new Date().toISOString() }));
    }
    if (method === "POST" && rawPath === "/vault/ingest") {
      const b = body ?? {};
      const files: any[] = b.files ?? [];
      if (!Array.isArray(files) || files.length === 0) return makeResponse(400, envelopeErr("INVALID_BATCH", "导入内容为空"));
      const hasSameName =
        b.strictConflictCheck === true &&
        files.some((f: any) => this.docs.some((d) => d.relPath.toLowerCase() === String(f.relPath).toLowerCase()));
      if (hasSameName && b.overwriteExisting !== true) {
        return makeResponse(409, envelopeErr("VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED", "存在同名文件，请确认是否覆盖"));
      }
      const createdDocIds: string[] = [];
      for (const file of files) {
        const existing = this.docs.find((d) => d.relPath.toLowerCase() === String(file.relPath).toLowerCase());
        if (existing) {
          if (b.overwriteExisting === true) {
            this.bumpDocVersion(existing, String(file.content));
            createdDocIds.push(existing.docId);
          }
          // without overwrite flag and no conflict check, skip existing
        } else {
          const docId = this.nextId("doc-ingest");
          const now = new Date().toISOString();
          this.docs.push({
            docId,
            relPath: file.relPath,
            title: String(file.relPath).split("/").pop()!.replace(/\.md$/i, ""),
            currentVersion: 1,
            body: file.content,
            aiVisible: file.aiVisible !== false,
            updatedAt: now,
            versions: [{ version: 1, content: file.content, sha256: hashDoc(docId, 1), createdAt: now }],
          });
          createdDocIds.push(docId);
        }
      }
      const batch = {
        batchId: this.nextId("batch"),
        rootFingerprint: "root-mock",
        sourceKind: b.sourceKind ?? "markdown",
        sourceLabel: b.sourceLabel ?? "批量录入",
        files: files.map((f: any) => f.relPath),
        docIds: createdDocIds,
        status: "committed",
        createdAt: new Date().toISOString(),
        rolledBackAt: null,
        rollbackReason: null,
      };
      this.batches.unshift(batch);
      return makeResponse(201, envelopeOk(batch));
    }
    if (method === "GET" && rawPath === "/vault/batches") {
      return makeResponse(200, envelopeOk(this.batches));
    }
    if (method === "POST" && segments[0] === "vault" && segments[1] === "batches" && segments[3] === "rollback") {
      const batch = this.batches.find((b) => b.batchId === segments[2]);
      if (!batch) return makeResponse(400, envelopeErr("BATCH_ROLLBACK_FAILED", "批次不存在"));
      if (batch.status === "rolled_back") return makeResponse(400, envelopeErr("BATCH_ROLLBACK_FAILED", "批次已经撤销过"));
      batch.status = "rolled_back";
      batch.rolledBackAt = new Date().toISOString();
      batch.rollbackReason = body?.reason ?? "owner_rollback";
      this.docs = this.docs.filter((d) => !batch.docIds.includes(d.docId));
      return makeResponse(200, envelopeOk(batch));
    }
    if (method === "POST" && rawPath === "/n1/knowledge/w3/study/scribe-draft") {
      const b = body ?? {};
      if (!String(b.instruction ?? "").trim()) return makeResponse(400, envelopeErr("INVALID_SCRIBE_INSTRUCTION", "请填写起草或润色要求"));
      return makeResponse(200, envelopeOk({ draft: `${this.scribeDraftText}\n要求：${b.instruction}`, model: "mock-model" }));
    }
    if (method === "GET" && rawPath === "/vault/trash") {
      return makeResponse(200, envelopeOk(this.trash));
    }
    if (method === "POST" && segments[0] === "vault" && segments[1] === "trash" && segments[3] === "restore") {
      const idx = this.trash.findIndex((t) => t.trashId === segments[2]);
      if (idx < 0) return makeResponse(404, envelopeErr("VAULT_TRASH_NOT_FOUND", "回收站条目不存在"));
      const item = this.trash.splice(idx, 1)[0];
      return makeResponse(200, envelopeOk({ docId: item.docId ?? "doc-restored", relPath: item.originalRelPath ?? "", title: item.title ?? "已恢复文档", currentVersion: 1, presence: "present" }));
    }
    if (method === "POST" && segments[0] === "vault" && segments[1] === "trash" && segments[3] === "purge") {
      if (body?.confirm !== true) return makeResponse(400, envelopeErr("VAULT_PURGE_CONFIRM_REQUIRED", "彻底删除需要显式确认"));
      const idx = this.trash.findIndex((t) => t.trashId === segments[2]);
      if (idx < 0) return makeResponse(404, envelopeErr("VAULT_TRASH_NOT_FOUND", "回收站条目不存在"));
      const item = this.trash.splice(idx, 1)[0];
      return makeResponse(200, envelopeOk({ trashId: item.trashId, docId: item.docId, originalRelPath: item.originalRelPath, purgedAt: new Date().toISOString(), versionCount: item.versionCount ?? 0 }));
    }

    /* ------------------------------- corpus ------------------------------- */
    if (method === "GET" && rawPath === "/n1/knowledge/corpus/facets") {
      return makeResponse(200, envelopeOk(this.facets));
    }
    if (method === "GET" && rawPath === "/n1/knowledge/corpus/search") {
      const q = query.q ?? "";
      if (!q.trim()) return makeResponse(400, envelopeErr("INVALID_INPUT", "搜索词不能为空"));
      const host = query.host;
      const items = this.corpusGroups
        .filter((g) => !host || g.host === host)
        .map((g) => ({
          ...g,
          hits: g.hits.filter((h: any) => h.snippet.includes(q)),
        }))
        .filter((g) => g.hits.length > 0);
      return makeResponse(200, envelopeOk({ items, nextCursor: null, warnings: [] }));
    }
    if (method === "GET" && rawPath === "/n1/knowledge/corpus/segment") {
      const id = String(query.segmentId ?? "");
      const meta = this.corpusProvenance[id]?.root?.meta;
      if (!meta) return makeResponse(404, envelopeErr("SEGMENT_NOT_FOUND", "没有找到这段原话"));
      const text = this.maskedSegmentText(id) ?? "";
      return makeResponse(
        200,
        envelopeOk({
          id: Number(id),
          loc: String(meta.loc ?? "L12"),
          role: String(meta.role ?? "user"),
          recordKind: "dialogue",
          occurredAt: String(meta.occurredAt ?? ""),
          text,
          truncated: false,
          previewTruncated: false,
          textFormat: "plain_text",
        }),
      );
    }
    if (method === "GET" && rawPath === "/n1/knowledge/corpus/transcript") {
      if (!query.host || !query.sessionId) {
        return makeResponse(400, envelopeErr("INVALID_INPUT", "缺少 host 或 sessionId"));
      }
      const anchor = Number(query.anchorSegmentId ?? 0);
      const prov = this.corpusProvenance[String(anchor)];
      if (!prov?.root?.meta) return makeResponse(404, envelopeErr("SEGMENT_NOT_FOUND", "没有找到这段原话"));
      const meta = prov.root.meta;
      const beforeRaw: any[] = Array.isArray(meta.contextBefore) ? meta.contextBefore : [];
      const afterRaw: any[] = Array.isArray(meta.contextAfter) ? meta.contextAfter : [];
      // Mirrors corpus-transcript.ts:36-52 `mapSegment`: every text is masked via readCorpusTextSafe.
      const segments = [
        ...beforeRaw.map((b, i) => ({
          id: anchor - (beforeRaw.length - i),
          role: String(b.role ?? "user"),
          occurredAt: String(b.occurredAt ?? ""),
          text: maskPiiText(String(b.text ?? "")),
        })),
        {
          id: anchor,
          loc: String(meta.loc ?? "L12"),
          role: String(meta.role ?? "user"),
          occurredAt: String(meta.occurredAt ?? ""),
          text: this.maskedSegmentText(String(anchor)) ?? "",
        },
        ...afterRaw.map((a, i) => ({
          id: anchor + i + 1,
          role: String(a.role ?? "assistant"),
          occurredAt: String(a.occurredAt ?? ""),
          text: maskPiiText(String(a.text ?? "")),
        })),
      ];
      return makeResponse(
        200,
        envelopeOk({
          session: {
            sessionId: query.sessionId,
            host: query.host,
            volumeId: meta.volumeId ?? "hot",
            title: meta.title ?? "",
          },
          segments,
          hasMoreBefore: false,
          hasMoreAfter: false,
        }),
      );
    }
    if (method === "POST" && rawPath === "/n1/knowledge/corpus/excerpt") {
      const b = body ?? {};
      const segmentId = String(b.segmentId ?? "");
      const masked = this.maskedSegmentText(segmentId);
      if (!segmentId || masked === null) return makeResponse(404, envelopeErr("SEGMENT_NOT_FOUND", "没有找到这段原话"));
      const text = typeof b.text === "string" && b.text.trim() ? b.text : masked;
      // Mirrors corpus-explorer-service.ts:160-164: segment.text is masked and `text` must be
      // an exact substring of that masked segment text, otherwise HTTP 400.
      if (!masked.includes(text)) {
        return makeResponse(400, envelopeErr("INVALID_CORPUS_QUERY", "摘录必须来自选中的原话"));
      }
      const proposalId = `adm_${this.nextId("excerpt")}`;
      this.ready.push({
        proposalId,
        scopeId: "role:knowledge",
        kind: "lesson",
        title: `摘录：${text.slice(0, 12)}`,
        body: text,
        status: "proposed",
        readyState: "ready",
        proposedBy: "owner",
        proposedAt: new Date().toISOString(),
        preflight: { passed: true, snoozed: false },
        storyCard: proposalStory(`摘录：${text.slice(0, 12)}`, text),
      });
      return makeResponse(200, envelopeOk({ memoryId: proposalId, status: "pending" }));
    }
    if (method === "GET" && rawPath === "/n1/knowledge/graph") {
      return makeResponse(200, envelopeOk(this.graph));
    }

    return makeResponse(404, envelopeErr("NOT_FOUND", `mock 未实现的接口：${method} ${rawPath}`));
  };

  install(): this {
    vi.stubGlobal("fetch", this.fetch);
    return this;
  }

  uninstall(): void {
    vi.unstubAllGlobals();
  }
}

export function createFixtureServer(options?: MockServerOptions): MockApiServer {
  return new MockApiServer(options);
}

export function createEmptyServer(options?: Omit<MockServerOptions, "empty">): MockApiServer {
  return new MockApiServer({ ...options, empty: true });
}
