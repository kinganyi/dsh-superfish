import type {
  BotPageApiClient,
  N1BotActiveSession,
  N1BotDetail,
  N1BotMemoryItem,
  N1BotSkillItem,
  N1BotSummary,
} from "../../shared/stage-n1-contracts.ts";
import type { EngineForPanel } from "../../domain/engine.ts";
import type { BotDetailView } from "../../domain/bots-functions.ts";
import type { ProjectMembershipView } from "../../domain/project-governance.ts";
import type { MemoryEntryView } from "../../domain/vault-push.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type {
  N1BotMemoryBucketGroup,
  N1BotMemoryBucketItem,
  N1BotMemoryBuckets,
} from "../../shared/n1-bot-overview-contract.ts";

export class N1BotError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "N1BotError";
    this.code = code;
    this.status = status;
  }
}

type ServiceAttribution = {
  readonly actorKind?: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly attribution?: Record<string, unknown>;
};

function unwrap<T>(result: DomainResult<T>): T {
  if (result.ok) return result.data;
  const status = result.code.endsWith("NOT_FOUND") || result.code === "BOT_NOT_FOUND" || result.code === "MEMORY_NOT_FOUND" ? 404 : 400;
  throw new N1BotError(result.code, result.message, status);
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function safe(value: unknown, max = 800): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max)}…`;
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

const ROLE_TITLES: Record<string, string> = {
  pm: "项目经理",
  leader: "工作线负责人",
  worker: "执行成员",
};

function taglineFor(bot: BotDetailView): string {
  return safe(bot.currentVersion?.whenText || bot.currentVersion?.expectedText || bot.currentVersion?.promptText || bot.name, 160);
}

function bioFor(bot: BotDetailView): string {
  return safe(bot.currentVersion?.promptText || bot.currentVersion?.expectedText || bot.currentVersion?.whenText || "", 2000);
}

function memoryItem(memory: MemoryEntryView): N1BotMemoryItem {
  return {
    id: memory.entryId,
    scopeLabel: safe(memory.scopeDisplayName, 160),
    projectId: memory.scopeKind === "project" ? memory.scopeId : null,
    kindLabel: kindLabel(memory.kind),
    body: safe(memory.body, 4000),
    updatedAt: memory.updatedAt,
    pinned: memory.tags.some((tag) => tag.toLowerCase() === "pinned" || tag === "置顶"),
  };
}

export class N1BotOverviewService implements BotPageApiClient {
  constructor(
    private readonly engine: EngineForPanel,
    private readonly controlDb?: SqlDatabase,
  ) {}

  private bots(): BotDetailView[] {
    return [...unwrap(this.engine.listBots())];
  }

  private projectName(projectId: string | null): string | null {
    if (!projectId) return null;
    const detail = this.engine.getProjectDetail(projectId);
    return detail.ok ? detail.data.project.name : projectId;
  }

  private memberships(projectId: string | null): readonly ProjectMembershipView[] {
    if (!projectId) return [];
    const result = this.engine.listProjectMemberships(projectId, { includeInactive: false });
    return result.ok ? result.data : [];
  }

  private activeSessions(botId: string): N1BotActiveSession[] {
    const sessions = unwrap(this.engine.listSessionsByBot(botId));
    return sessions
      .filter((session) => session.host === "dsh" && !session.hostArchived && !session.hostBlank && session.status !== "closed" && session.status !== "lost")
      .map((session) => {
        const member = this.memberships(session.projectId).find((item) => item.sessionUid === session.sessionUid && item.botId === botId);
        return {
          projectId: session.projectId,
          projectName: this.projectName(session.projectId),
          sessionUid: session.sessionUid,
          hostSessionId: session.sessionId || null,
          sessionTitle: safe(session.title || session.sessionUid, 160),
          roleTitle: ROLE_TITLES[member?.role ?? ""] ?? "",
          status: session.status,
        } satisfies N1BotActiveSession;
      });
  }

  private projectMemoryCandidates(): MemoryEntryView[] {
    const kinds = ["fact", "rule", "lesson", "procedure", "episode", "identity", "artifact", "preference"] as const;
    const byId = new Map<string, MemoryEntryView>();
    for (const kind of kinds) {
      const res = this.engine.listMemories({ scopeKind: "project", kind, limit: 200 });
      if (res.ok) for (const memory of res.data) byId.set(memory.entryId, memory);
    }
    const all = this.engine.listMemories({ scopeKind: "project", limit: 200 });
    if (all.ok) for (const memory of all.data) byId.set(memory.entryId, memory);
    return [...byId.values()];
  }

  /** 该 BOT 实际参与（有活跃岗位席位）的项目 ID 集：同时看 listProjects 与它自己的会话，再按活跃 membership 核验。 */
  private botProjectIds(botId: string): Set<string> {
    const candidates = new Set<string>();
    try {
      if (typeof this.engine.listProjects === "function") {
        const listed = this.engine.listProjects();
        if (listed.ok) for (const project of listed.data) candidates.add(project.projectId);
      }
    } catch {
      /* older ports without listProjects: fall through to session-derived projects */
    }
    try {
      const sessions = this.engine.listSessionsByBot(botId);
      if (sessions.ok) for (const session of sessions.data) if (session.projectId) candidates.add(session.projectId);
    } catch {
      /* best effort */
    }
    const active = new Set<string>();
    for (const projectId of candidates) {
      try {
        const memberships = this.engine.listProjectMemberships(projectId, { includeInactive: false });
        if (memberships.ok && memberships.data.some((item) => item.botId === botId && item.status === "active")) {
          active.add(projectId);
        }
      } catch {
        /* skip unreadable project */
      }
    }
    return active;
  }

  /** 现有数据模型里「项目内个人记忆」的真实归属判据：项目内、且由该 BOT 写出（created_by_kind='bot' + created_by_id=botId）。 */
  private isPersonalProjectMemory(memory: MemoryEntryView, botId: string): boolean {
    return memory.scopeKind === "project" && memory.createdByKind === "bot" && memory.createdById === botId;
  }

  private bucketItem(memory: MemoryEntryView): N1BotMemoryBucketItem {
    return {
      entryId: memory.entryId,
      title: safe(memory.title, 200),
      excerpt: safe(memory.body, 240),
      kind: memory.kind,
      kindLabel: kindLabel(memory.kind),
      updatedAt: memory.updatedAt,
      pinned: memory.tags.some((tag) => tag.toLowerCase() === "pinned" || tag === "置顶"),
    };
  }

  private bucketGroups(ids: ReadonlySet<string>, memories: readonly MemoryEntryView[]): N1BotMemoryBucketGroup[] {
    const groups = new Map<string, { projectId: string; projectName: string; items: N1BotMemoryBucketItem[] }>();
    for (const projectId of ids) {
      groups.set(projectId, { projectId, projectName: this.projectName(projectId) ?? projectId, items: [] });
    }
    for (const memory of memories) {
      const group = groups.get(memory.scopeId);
      if (group) group.items.push(this.bucketItem(memory));
    }
    return [...groups.values()];
  }

  /** 三类记忆分桶：① 自身长期记忆 ② 参与项目的共享记忆 ③ 在该项目中的个人记忆。 */
  async getBotMemoryBuckets(botId: string): Promise<N1BotMemoryBuckets> {
    const id = clean(botId);
    if (!id) throw new N1BotError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    unwrap(this.engine.getBotDetail(id));
    const ids = this.botProjectIds(id);
    const scoped = this.projectMemoryCandidates().filter((memory) => ids.has(memory.scopeId));
    const personal = scoped.filter((memory) => this.isPersonalProjectMemory(memory, id));
    const shared = scoped.filter((memory) => !this.isPersonalProjectMemory(memory, id));
    return {
      botId: id,
      longTerm: unwrap(this.engine.listBotSharedMemories(id, 200)).map((memory) => this.bucketItem(memory)),
      projectShared: this.bucketGroups(ids, shared),
      projectPersonal: this.bucketGroups(ids, personal),
      personalMemoryModelSupported: true,
      personalMemoryModelNote: "个人项目记忆按真实归属字段识别：项目内、created_by_kind='bot' 且 created_by_id 为该 BOT 的记忆。",
    };
  }

  private skills(bot: BotDetailView): N1BotSkillItem[] {
    return bot.mountedFunctions.map((skill) => ({
      skillId: skill.functionId,
      title: safe(skill.name, 160),
      summary: safe(skill.summary, 600),
      version: `v${skill.revision}`,
      enabled: skill.status !== "retired" && skill.status !== "deprecated",
    }));
  }

  private descriptionColumn(): "description" | "bio" | null {
    if (!this.controlDb) return null;
    const columns = this.controlDb.prepare("PRAGMA table_info(sf_bots)").all();
    for (const row of columns) {
      const name = String(row.name ?? "");
      if (name === "description" || name === "bio") return name;
    }
    return null;
  }

  private storedDescription(botId: string): string | null {
    const column = this.descriptionColumn();
    if (!column || !this.controlDb) return null;
    const row = this.controlDb.prepare(`SELECT "${column}" AS value FROM sf_bots WHERE bot_id = ?`).get(botId);
    return row?.value === null || row?.value === undefined ? "" : String(row.value);
  }

  private summary(bot: BotDetailView, projectMemories: readonly MemoryEntryView[]): N1BotSummary {
    const ownMemories = unwrap(this.engine.listBotSharedMemories(bot.botId, 200));
    const ids = this.botProjectIds(bot.botId);
    const scoped = projectMemories.filter((memory) => ids.has(memory.scopeId));
    return {
      botId: bot.botId,
      name: safe(bot.name, 160),
      tagline: taglineFor(bot),
      avatarUrl: bot.personaRef && /^(?:https?:|data:image\/)/i.test(bot.personaRef) ? bot.personaRef : null,
      skillCount: bot.mountedFunctions.length,
      memoryCount: ownMemories.length + scoped.length,
    };
  }

  async listBotSummaries(): Promise<N1BotSummary[]> {
    const projectMemories = this.projectMemoryCandidates();
    return this.bots().map((bot) => this.summary(bot, projectMemories));
  }

  async getBotDetail(botId: string): Promise<N1BotDetail> {
    const id = clean(botId);
    if (!id) throw new N1BotError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    return this.readDetail(id);
  }

  private readDetail(id: string, acceptedBio?: string): N1BotDetail {
    const bot = unwrap(this.engine.getBotDetail(id));
    const ownMemories = [...unwrap(this.engine.listBotSharedMemories(id, 200))];
    const ids = this.botProjectIds(id);
    const projectMemories = this.projectMemoryCandidates()
      .filter((memory) => ids.has(memory.scopeId) && !this.isPersonalProjectMemory(memory, id));
    const version = bot.currentVersion;
    // Older ports can acknowledge the update without projecting spec fields in their detail view.
    const description = version && "profileBio" in version && typeof version.profileBio === "string"
      ? version.profileBio : acceptedBio ?? this.storedDescription(id);
    return {
      botId: bot.botId,
      name: safe(bot.name, 160),
      tagline: taglineFor(bot),
      bio: description ?? bioFor(bot),
      avatarUrl: bot.personaRef && /^(?:https?:|data:image\/)/i.test(bot.personaRef) ? bot.personaRef : null,
      skills: this.skills(bot),
      longTermMemories: ownMemories.map(memoryItem),
      projectMemories: projectMemories.map(memoryItem),
      activeSessions: this.activeSessions(id),
    };
  }

  async updateBotProfile(
    botId: string,
    input: { name?: string; bio?: string },
    actorId = "human:owner",
    attribution?: ServiceAttribution,
  ): Promise<N1BotDetail> {
    const id = clean(botId);
    if (!id) throw new N1BotError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    if (input.name !== undefined) {
      const name = clean(input.name);
      if (!name) throw new N1BotError("INVALID_BOT_NAME", "BOT 名称不能为空", 400);
      unwrap(this.engine.renameBot(id, name, actorId, {
        actorKind: attribution?.actorKind ?? "human",
        attribution: attribution?.attribution,
      }));
    }
    if (input.bio !== undefined) {
      const profileBio = safe(input.bio, 2000).slice(0, 2000);
      unwrap(this.engine.updateBotVersion(id, { profileBio }, actorId, {
        actorKind: attribution?.actorKind ?? "human",
        attribution: attribution?.attribution,
      }));
      return this.readDetail(id, profileBio);
    }
    return this.getBotDetail(id);
  }

  async forgetBotMemory(
    botId: string,
    memoryId: string,
    actorId = "human:owner",
    attribution?: ServiceAttribution,
  ): Promise<void> {
    const id = clean(botId);
    const entryId = clean(memoryId);
    const ownMemories = unwrap(this.engine.listBotSharedMemories(id, 200));
    if (!ownMemories.some((memory) => memory.entryId === entryId)) {
      throw new N1BotError("BOT_MEMORY_NOT_FOUND", "该记忆不属于当前 BOT", 404);
    }
    unwrap(this.engine.forgetMemory(entryId, "伙伴 BOT 页发起遗忘", actorId, {
      actorKind: attribution?.actorKind ?? "human",
      attribution: attribution?.attribution,
    }));
  }
}
