/**
 * W3 伙伴 BOT 页深化 · 第 ③ 类「TA 在该项目中的个人项目记忆」。
 *
 * 设计：记忆本体仍在 mem_entries（scope_kind='bot' + scope_id=botId，经 engine.writeMemory
 * 正式创建，享有统一检索 / 遗忘 / 来源能力）；memory 0011 的 sf_bot_project_personal_memory
 * 只记录「某 BOT 在某项目中的个人项目记忆桶归属」。三类桶互斥：
 *   ① 自身长期记忆 = scope_kind='bot' 且 scope_id=botId，且未归入任何项目个人桶的 active 记录
 *   ② 项目共享记忆 = 该项目 scope_kind='project' 的 active 记录（剔除已被任一个人桶认领的条目）
 *   ③ 项目个人记忆 = 本表 (bot_id, project_id) 关联的 mem_entries active 记录
 */
import type { CallAttributionOptions, EngineForPanel } from "../../domain/engine.ts";
import { contentHash } from "../../domain/hashing.ts";
import { nowIso } from "../../domain/ids.ts";
import { redactMemoryFieldsForPersistence } from "../../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { randomUUID } from "node:crypto";

export class W3PartnerError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "W3PartnerError";
    this.code = code;
    this.status = status;
  }
}

export interface W3PartnerMemoryItem {
  readonly entryId: string;
  readonly title: string;
  readonly excerpt: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
  readonly aiVisible: boolean;
  readonly sourceCount: number;
}

/** 长期记忆「当前生效版本」：在 W3PartnerMemoryItem 基础上附带完整正文，供冲突恢复对照/重试。 */
export interface W3PartnerLongTermCurrent extends W3PartnerMemoryItem {
  readonly body: string;
}

export interface W3PartnerProjectBucket {
  readonly projectId: string;
  readonly projectName: string;
  readonly shared: readonly W3PartnerMemoryItem[];
  readonly personal: readonly W3PartnerMemoryItem[];
  readonly sharedCount: number;
  readonly personalCount: number;
}

export interface W3PartnerMemoryBuckets {
  readonly botId: string;
  readonly longTerm: readonly W3PartnerMemoryItem[];
  readonly longTermCount: number;
  readonly projects: readonly W3PartnerProjectBucket[];
  readonly totalCount: number;
  readonly countNote: string;
  readonly generatedAt: string;
}

export interface W3PartnerMemoryCount {
  readonly botId: string;
  readonly totalCount: number;
  readonly longTermCount: number;
  readonly projectSharedCount: number;
  readonly projectPersonalCount: number;
}

export interface W3PartnerMemoryListResult {
  readonly items: readonly W3PartnerMemoryItem[];
  readonly total: number;
  readonly truncated: boolean;
}

const MEMORY_KINDS = new Set(["fact", "rule", "lesson", "procedure", "episode", "identity", "artifact", "preference"]);

function kindLabel(kind: string): string {
  const labels: Record<string, string> = {
    fact: "事实", rule: "规则", lesson: "教训", procedure: "流程",
    episode: "经历", identity: "身份", artifact: "产物", preference: "偏好",
  };
  return labels[kind] ?? (kind || "记忆");
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function excerpt(text: unknown, max = 240): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function jsonArray(text: unknown): unknown[] {
  try {
    const parsed = JSON.parse(String(text ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function itemFromRow(row: Record<string, unknown>): W3PartnerMemoryItem {
  const tags = jsonArray(row.tags_json).map((tag) => String(tag));
  const kind = String(row.kind ?? "");
  return {
    entryId: String(row.entry_id ?? ""),
    title: String(row.title ?? ""),
    excerpt: excerpt(row.body),
    kind,
    kindLabel: kindLabel(kind),
    updatedAt: String(row.updated_at ?? ""),
    pinned: tags.some((tag) => tag.toLowerCase() === "pinned" || tag === "置顶"),
    aiVisible: Number(row.ai_visible) === 1,
    sourceCount: jsonArray(row.source_refs_json).length,
  };
}

function asStatus(status: number | undefined, fallback = 400): number {
  return typeof status === "number" && status >= 400 && status < 600 ? status : fallback;
}

function statusFromCode(code: string, fallback = 400): number {
  if (code.endsWith("NOT_FOUND") || code === "BOT_NOT_FOUND" || code === "MEMORY_NOT_FOUND") return 404;
  if (code.includes("CONFLICT") || code.includes("EXISTS")) return 409;
  return fallback;
}

export class W3ProjectPersonalMemoryService {
  constructor(
    private readonly engine: EngineForPanel,
    private readonly memoryDb: SqlDatabase,
    private readonly controlDb?: SqlDatabase,
  ) {}

  /** 该 BOT 真实参与（sf_project_memberships.status='active'）的项目，来自正式成员关系表。 */
  private participatingProjects(botId: string): Array<{ projectId: string; projectName: string }> {
    if (this.controlDb) {
      const rows = this.controlDb
        .prepare(
          `SELECT DISTINCT m.project_id AS project_id, p.name AS project_name
             FROM sf_project_memberships m
             JOIN sf_projects p ON p.project_id = m.project_id
            WHERE m.bot_id = ? AND m.status = 'active'
            ORDER BY p.name ASC, m.project_id ASC`,
        )
        .all(botId) as Array<Record<string, unknown>>;
      return rows.map((row) => ({
        projectId: String(row.project_id),
        projectName: String(row.project_name ?? row.project_id),
      }));
    }
    // Fallback for ports without a control DB handle: same predicate via engine reads.
    const found = new Map<string, string>();
    const listed = this.engine.listProjects();
    if (listed.ok) {
      for (const project of listed.data) {
        const memberships = this.engine.listProjectMemberships(project.projectId, { includeInactive: false });
        if (memberships.ok && memberships.data.some((m) => m.botId === botId && m.status === "active")) {
          found.set(project.projectId, project.name);
        }
      }
    }
    return [...found.entries()].map(([projectId, projectName]) => ({ projectId, projectName }));
  }

  private requireBot(botId: string): void {
    const id = clean(botId);
    if (!id) throw new W3PartnerError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    const detail = this.engine.getBotDetail(id);
    if (!detail.ok) throw new W3PartnerError(detail.code || "BOT_NOT_FOUND", detail.message || "没有找到这位伙伴", 404);
  }

  listBuckets(botId: string): W3PartnerMemoryBuckets {
    const id = clean(botId);
    this.requireBot(id);
    const projects = this.participatingProjects(id);

    const longTermCount = Number(
      this.memoryDb
        .prepare(
          `SELECT COUNT(*) AS n FROM mem_entries e
            WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)`,
        )
        .get(id)?.n ?? 0,
    );
    const longTermRows = this.memoryDb
      .prepare(
        `SELECT e.entry_id, e.title, e.body, e.kind, e.updated_at, e.tags_json, e.ai_visible, e.source_refs_json
           FROM mem_entries e
          WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)
          ORDER BY e.updated_at DESC, e.entry_id ASC LIMIT 200`,
      )
      .all(id) as Array<Record<string, unknown>>;

    const projectBuckets: W3PartnerProjectBucket[] = [];
    let sharedTotal = 0;
    let personalTotal = 0;
    for (const project of projects) {
      const sharedCount = Number(
        this.memoryDb
          .prepare(
            `SELECT COUNT(*) AS n FROM mem_entries e
              WHERE e.scope_kind = 'project' AND e.scope_id = ? AND e.status = 'active'
                AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)`,
          )
          .get(project.projectId)?.n ?? 0,
      );
      const shared = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.title, e.body, e.kind, e.updated_at, e.tags_json, e.ai_visible, e.source_refs_json
             FROM mem_entries e
            WHERE e.scope_kind = 'project' AND e.scope_id = ? AND e.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)
            ORDER BY e.updated_at DESC, e.entry_id ASC LIMIT 200`,
        )
        .all(project.projectId) as Array<Record<string, unknown>>;
      const personalRows = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.title, e.body, e.kind, e.updated_at, e.tags_json, e.ai_visible, e.source_refs_json
             FROM sf_bot_project_personal_memory p
             JOIN mem_entries e ON e.entry_id = p.memory_id
            WHERE p.bot_id = ? AND p.project_id = ? AND e.status = 'active'
              AND e.scope_kind = 'bot' AND e.scope_id = ?
            ORDER BY p.created_at DESC, e.entry_id ASC`,
        )
        .all(id, project.projectId, id) as Array<Record<string, unknown>>;
      const personal = personalRows;
      sharedTotal += sharedCount;
      personalTotal += personal.length;
      projectBuckets.push({
        projectId: project.projectId,
        projectName: project.projectName,
        shared: shared.map(itemFromRow),
        personal: personal.map(itemFromRow),
        sharedCount,
        personalCount: personal.length,
      });
    }
    const totalCount = longTermCount + sharedTotal + personalTotal;
    return {
      botId: id,
      longTerm: longTermRows.map(itemFromRow),
      longTermCount,
      projects: projectBuckets,
      totalCount,
      countNote: `统计口径：自身长期 = scope_kind='bot' 且 scope_id=botId 的 active 记忆（剔除已归入项目个人桶的条目）；项目共享 = 该项目 scope_kind='project' 的 active 记忆（剔除已归入任意个人桶的条目）；项目个人 = 本 BOT 在该项目的桶归属表所关联的 active 记忆。三类互斥、按 entry_id 去重，totalCount = 三类计数之和（${totalCount}）。`,
      generatedAt: nowIso(),
    };
  }

  listMemoryCounts(): W3PartnerMemoryCount[] {
    const listed = this.engine.listBots();
    if (!listed.ok) throw new W3PartnerError(listed.code || "BOT_LIST_FAILED", listed.message || "伙伴名录读取失败", 500);
    return listed.data.map((bot) => {
      const buckets = this.listBuckets(bot.botId);
      const projectSharedCount = buckets.projects.reduce((sum, group) => sum + group.sharedCount, 0);
      const projectPersonalCount = buckets.projects.reduce((sum, group) => sum + group.personalCount, 0);
      return {
        botId: bot.botId,
        totalCount: buckets.totalCount,
        longTermCount: buckets.longTermCount,
        projectSharedCount,
        projectPersonalCount,
      };
    });
  }

  /**
   * 在 mem_entries 正式创建一条 scope_kind='bot' / scope_id=botId 的真实记忆，并在同一
   * memoryDb 事务里登记桶归属；任一步失败整笔回滚，不留孤儿。
   */
  addPersonalMemory(
    input: { botId: string; projectId: string; title: string; body: string; tags?: readonly string[]; kind?: string },
    actorId = "owner",
    options?: CallAttributionOptions,
  ): W3PartnerMemoryItem {
    const botId = clean(input.botId);
    const projectId = clean(input.projectId);
    this.requireBot(botId);
    if (!projectId) throw new W3PartnerError("INVALID_PROJECT_ID", "请选择项目", 400);
    if (!this.participatingProjects(botId).some((project) => project.projectId === projectId)) {
      throw new W3PartnerError("W3_PROJECT_NOT_PARTICIPATED", "该伙伴没有参与这个项目，不能在这里新增个人项目记忆。", 403);
    }
    const title = clean(input.title);
    if (!title) throw new W3PartnerError("INVALID_MEMORY_TITLE", "请填写记忆标题", 400);
    const body = typeof input.body === "string" ? input.body.trim() : "";
    if (!body) throw new W3PartnerError("INVALID_MEMORY_BODY", "请填写记忆正文", 400);
    const kind = clean(input.kind) || "fact";
    if (!MEMORY_KINDS.has(kind)) throw new W3PartnerError("INVALID_MEMORY_KIND", "记忆类型无效", 400);
    const tags = Array.isArray(input.tags)
      ? input.tags.map((tag) => String(tag).trim()).filter((tag) => tag.length > 0)
      : [];

    return inImmediateTx(this.memoryDb, () => {
      // 【O01+O02】写前预检：与 storage.writeMemory 完全同口径的脱敏 + contentHash 去重。
      // 命中既有 active 记忆时：同桶 -> 幂等直接返回（不调 writeMemory，零新事件/审计）；
      // 未归桶的自身长期记忆 / 其它项目桶 -> 写前 409，绝不把旧记忆偷偷改归本项目。
      const redacted = redactMemoryFieldsForPersistence({ title, body, tags });
      const contentHashValue = contentHash(redacted.title, redacted.body);
      const sameContent = this.memoryDb
        .prepare("SELECT entry_id FROM mem_entries WHERE scope_kind = 'bot' AND scope_id = ? AND content_hash = ? AND status = 'active' LIMIT 1")
        .get(botId, contentHashValue) as Record<string, unknown> | undefined;
      if (sameContent) {
        const sameId = String(sameContent.entry_id);
        const sameBucket = this.memoryDb
          .prepare("SELECT bot_id, project_id FROM sf_bot_project_personal_memory WHERE memory_id = ?")
          .get(sameId) as Record<string, unknown> | undefined;
        if (sameBucket && String(sameBucket.bot_id) === botId && String(sameBucket.project_id) === projectId) {
          return itemFromRow(this.memoryDb.prepare("SELECT * FROM mem_entries WHERE entry_id = ?").get(sameId) as Record<string, unknown>);
        }
        throw new W3PartnerError(
          "W3_PERSONAL_MEMORY_DEDUP_CONFLICT",
          "已有相同内容的记忆存在于自身长期记忆或其它项目桶中，为避免改变原记忆归属，请补充本项目特有细节后再保存",
          409,
        );
      }
      const written = this.engine.writeMemory({
        scopeKind: "bot",
        scopeId: botId,
        kind: kind as never,
        title,
        body,
        tags,
        createdByKind: "human",
        createdById: actorId,
        origin: "human",
        attribution: options?.attribution,
      });
      if (!written.ok) throw new W3PartnerError(written.code || "MEMORY_WRITE_FAILED", written.message || "记忆写入失败", statusFromCode(written.code || ""));
      const entry = written.data.entry;
      if (entry.scopeKind !== "bot" || entry.scopeId !== botId) {
        throw new W3PartnerError("W3_PERSONAL_MEMORY_SCOPE", "记忆写入的作用域不符合预期", 500);
      }
      if (written.data.deduplicated) {
        // 预检后被并发写入抢先的去重命中：去重命中不发 memory.written 事件，可在事务内安全抛错。
        const racedBucket = this.memoryDb
          .prepare("SELECT bot_id, project_id FROM sf_bot_project_personal_memory WHERE memory_id = ?")
          .get(entry.entryId) as Record<string, unknown> | undefined;
        if (racedBucket && String(racedBucket.bot_id) === botId && String(racedBucket.project_id) === projectId) {
          return itemFromRow(this.memoryDb.prepare("SELECT * FROM mem_entries WHERE entry_id = ?").get(entry.entryId) as Record<string, unknown>);
        }
        throw new W3PartnerError(
          "W3_PERSONAL_MEMORY_DEDUP_CONFLICT",
          "已有相同内容的记忆存在于自身长期记忆或其它项目桶中，为避免改变原记忆归属，请补充本项目特有细节后再保存",
          409,
        );
      }
      const existing = this.memoryDb
        .prepare("SELECT id, bot_id, project_id FROM sf_bot_project_personal_memory WHERE memory_id = ?")
        .get(entry.entryId) as Record<string, unknown> | undefined;
      if (existing) {
        if (String(existing.bot_id) === botId && String(existing.project_id) === projectId) {
          return itemFromRow(this.memoryDb.prepare("SELECT * FROM mem_entries WHERE entry_id = ?").get(entry.entryId) as Record<string, unknown>);
        }
        throw new W3PartnerError("W3_PERSONAL_MEMORY_ALREADY_BUCKETED", "这条记忆已经归在另一个项目个人记忆桶里。", 409);
      }
      this.memoryDb
        .prepare(
          `INSERT INTO sf_bot_project_personal_memory (id, bot_id, project_id, memory_id, created_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(`bppm_${randomUUID()}`, botId, projectId, entry.entryId, nowIso(), actorId);
      const row = this.memoryDb.prepare("SELECT * FROM mem_entries WHERE entry_id = ?").get(entry.entryId) as Record<string, unknown>;
      return itemFromRow(row);
    });
  }

  /**
   * 从该项目个人记忆桶移除归属：只 DELETE 桶关联，不动 mem_entries 本体。
   * 语义：该记忆回到伙伴自身长期记忆（scope_kind='bot'），不丢数据；不是遗忘。
   */
  removePersonalMemory(input: { botId: string; projectId: string; memoryId: string }): { removed: true; memoryId: string; note: string } {
    const botId = clean(input.botId);
    const projectId = clean(input.projectId);
    const memoryId = clean(input.memoryId);
    this.requireBot(botId);
    const row = this.memoryDb
      .prepare("SELECT id FROM sf_bot_project_personal_memory WHERE bot_id = ? AND project_id = ? AND memory_id = ?")
      .get(botId, projectId, memoryId) as Record<string, unknown> | undefined;
    if (!row) throw new W3PartnerError("W3_PERSONAL_MEMORY_NOT_FOUND", "这条记忆不在此项目个人记忆桶中", 404);
    this.memoryDb.prepare("DELETE FROM sf_bot_project_personal_memory WHERE id = ?").run(String(row.id));
    return {
      removed: true,
      memoryId,
      note: "已从该项目个人记忆桶移除归属；记忆本体仍在伙伴自身长期记忆里，不会被删除。",
    };
  }

  private currentLongTerm(botId: string, memoryId: string) {
    this.requireBot(botId);
    const row = this.memoryDb.prepare(`SELECT * FROM mem_entries e
      WHERE e.entry_id = ? AND e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)`).get(memoryId,botId);
    if (!row) throw new W3PartnerError("MEMORY_NOT_CURRENT","这条长期记忆已变化或不属于当前伙伴，请刷新后重试。",409);
    return row;
  }

  readLongTerm(botId:string,memoryId:string) {
    const row = this.currentLongTerm(botId,memoryId);
    return {title:String(row.title),body:String(row.body),updatedAt:String(row.updated_at)};
  }

  /**
   * 只读解析某条长期记忆的逻辑链末端：同一 bot scope 内沿 supersedes_entry_id 向后查找
   * 当前 active 条目。绝不放宽 readLongTerm/saveLongTerm 对旧 id 的严格拒绝，也不跨 bot。
   */
  resolveCurrentLongTerm(botId: string, memoryId: string): W3PartnerLongTermCurrent {
    const id = clean(botId);
    const startId = clean(memoryId);
    this.requireBot(id);
    if (!startId) throw new W3PartnerError("MEMORY_NOT_CURRENT", "这条长期记忆已变化或不属于当前伙伴，请刷新后重试。", 409);
    const start = this.memoryDb
      .prepare(
        `SELECT entry_id, status, supersedes_entry_id FROM mem_entries e
          WHERE e.entry_id = ? AND e.scope_kind = 'bot' AND e.scope_id = ?
            AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)`,
      )
      .get(startId, id) as Record<string, unknown> | undefined;
    if (!start) {
      throw new W3PartnerError("MEMORY_NOT_CURRENT", "这条长期记忆已变化或不属于当前伙伴，请刷新后重试。", 409);
    }
    let currentId = String(start.entry_id);
    let status = String(start.status ?? "");
    const visited = new Set<string>([currentId]);
    for (let hop = 0; status !== "active" && hop < 32; hop += 1) {
      if (status !== "superseded") break;
      const next = this.memoryDb
        .prepare(
          `SELECT entry_id, status FROM mem_entries e
            WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.supersedes_entry_id = ?
              AND e.status IN ('active', 'superseded')
              AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)
            ORDER BY CASE e.status WHEN 'active' THEN 0 ELSE 1 END, e.created_at DESC, e.entry_id DESC LIMIT 1`,
        )
        .get(id, currentId) as Record<string, unknown> | undefined;
      if (!next) break;
      const nextId = String(next.entry_id);
      if (visited.has(nextId)) break;
      visited.add(nextId);
      currentId = nextId;
      status = String(next.status ?? "");
    }
    if (status !== "active") {
      throw new W3PartnerError("MEMORY_NOT_CURRENT", "这条长期记忆已变化或没有可用的最新版本，请刷新后重试。", 409);
    }
    const row = this.currentLongTerm(id, currentId);
    return { ...itemFromRow(row), body: String(row.body ?? "") };
  }

  saveLongTerm(botId:string,input:{memoryId?:string; updatedAt?:string; title:string; body:string},actorId:string,options?:CallAttributionOptions) {
    this.requireBot(botId);
    const title = clean(input.title), body = input.body.trim();
    if(!title || !body) throw new W3PartnerError("EMPTY_MEMORY","请填写标题和想要记住的内容。",400);
    return inImmediateTx(this.memoryDb,()=>{
      const old = input.memoryId ? this.currentLongTerm(botId,input.memoryId) : undefined;
      if(old && input.updatedAt!==old.updated_at) throw new W3PartnerError("STALE_MEMORY","这条记忆已被更新，请重新打开后核对。",409);
      const safe = redactMemoryFieldsForPersistence({title,body,tags:[]});
      if(this.memoryDb.prepare("SELECT 1 FROM mem_entries WHERE scope_kind='bot' AND scope_id=? AND content_hash=? AND status='active' LIMIT 1")
        .get(botId,contentHash(safe.title,safe.body))) throw new W3PartnerError("DUPLICATE_MEMORY","已存在相同内容，请核对后再保存。",409);
      // Retain the historical record and its relationships. Do not broaden visibility on correction.
      const written=this.engine.writeMemory({
        scopeKind:"bot", scopeId:botId, kind:(old?.kind??"fact") as Parameters<typeof this.engine.writeMemory>[0]["kind"],
        title,body,createdByKind:"human",createdById:actorId,origin:"human",attribution:options?.attribution,
        ...(old ? {supersedesEntryId:input.memoryId,aiVisible:Number(old.ai_visible)===1,sourceRefs:jsonArray(old.source_refs_json),
          tags:jsonArray(old.tags_json).map(String),decayClass:old.decay_class as Parameters<typeof this.engine.writeMemory>[0]["decayClass"]} : {})
      });
      if(!written.ok)throw new W3PartnerError(written.code,written.message,statusFromCode(written.code));
      if(written.data.deduplicated)throw new W3PartnerError("MEMORY_EXISTS","已有相同记忆。",409);
      return itemFromRow(this.currentLongTerm(botId,written.data.entry.entryId));
    });
  }

  /** 复用正式 AI 可见性更新接口（engine.setMemoryAiVisible，写 memory.visibility_changed 事件）。 */
  setMemoryAiVisible(
    input: { botId: string; memoryId: string; aiVisible: boolean },
    actorId = "owner",
    options?: CallAttributionOptions,
  ): { entryId: string; aiVisible: boolean } {
    const botId = clean(input.botId);
    const memoryId = clean(input.memoryId);
    this.requireBot(botId);
    const detail = this.engine.getMemoryDetail(memoryId);
    if (!detail.ok) throw new W3PartnerError(detail.code || "MEMORY_NOT_FOUND", detail.message || "没有找到这条记忆", 404);
    if (detail.data.scopeKind !== "bot" || detail.data.scopeId !== botId) {
      throw new W3PartnerError("W3_MEMORY_NOT_BOT_OWNED", "只能切换这位伙伴自己的记忆的 AI 可见性", 404);
    }
    const updated = this.engine.setMemoryAiVisible(memoryId, input.aiVisible === true, actorId, options);
    if (!updated.ok) throw new W3PartnerError(updated.code || "MEMORY_VISIBILITY_FAILED", updated.message || "AI 可见性切换失败", 400);
    return { entryId: memoryId, aiVisible: updated.data.aiVisible };
  }

  /** 两跳出处（复用 engine.resolveProvenance2Hop 正式只读接口）。 */
  getMemoryProvenance(memoryId: string): {
    readonly entryId: string;
    readonly root: { kind: string; id: string; title: string; excerpt: string };
    readonly hop1: ReadonlyArray<{ rel: string; direction: string; node: { kind: string; id: string; title: string; excerpt: string } }>;
    readonly hop2: ReadonlyArray<{ rel: string; direction: string; node: { kind: string; id: string; title: string; excerpt: string } }>;
  } {
    const id = clean(memoryId);
    if (!id) throw new W3PartnerError("INVALID_MEMORY_ID", "记忆标识不能为空", 400);
    const result = this.engine.resolveProvenance2Hop("memory", id);
    if (!result.ok) throw new W3PartnerError(result.code || "PROVENANCE_NOT_FOUND", result.message || "没有找到这条记忆的出处", 404);
    const graph = result.data;
    const node = (value: { kind: string; id: string; title: string; excerpt: string }) => ({
      kind: String(value.kind), id: String(value.id), title: String(value.title), excerpt: excerpt(value.excerpt, 400),
    });
    return {
      entryId: id,
      root: node(graph.root as never),
      hop1: graph.hop1.map((edge) => ({ rel: String(edge.rel), direction: String(edge.direction), node: node(edge.node as never) })),
      hop2: graph.hop2.map((edge) => ({ rel: String(edge.rel), direction: String(edge.direction), node: node(edge.node as never) })),
    };
  }
}

export { asStatus as w3StatusOf };
