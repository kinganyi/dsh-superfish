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
          roleTitle: safe(member?.title || (member?.role === "pm" ? "项目负责人" : member?.role === "worker" ? "执行成员" : ""), 120),
          status: session.status,
        } satisfies N1BotActiveSession;
      });
  }

  private projectMemories(): MemoryEntryView[] {
    return [...unwrap(this.engine.listMemories({ scopeKind: "project", limit: 200 }))];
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

  private updateDescription(botId: string, bio: string): boolean {
    const column = this.descriptionColumn();
    if (!column || !this.controlDb) return false;
    const result = this.controlDb.prepare(`UPDATE sf_bots SET "${column}" = ? WHERE bot_id = ?`).run(bio, botId);
    return Number(result.changes ?? 0) > 0;
  }

  private summary(bot: BotDetailView, projectMemories: readonly MemoryEntryView[]): N1BotSummary {
    const ownMemories = unwrap(this.engine.listBotSharedMemories(bot.botId, 200));
    return {
      botId: bot.botId,
      name: safe(bot.name, 160),
      tagline: taglineFor(bot),
      avatarUrl: bot.personaRef && /^(?:https?:|data:image\/)/i.test(bot.personaRef) ? bot.personaRef : null,
      skillCount: bot.mountedFunctions.length,
      memoryCount: ownMemories.length + projectMemories.length,
    };
  }

  async listBotSummaries(): Promise<N1BotSummary[]> {
    const projectMemories = this.projectMemories();
    return this.bots().map((bot) => this.summary(bot, projectMemories));
  }

  async getBotDetail(botId: string): Promise<N1BotDetail> {
    const id = clean(botId);
    if (!id) throw new N1BotError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    const bot = unwrap(this.engine.getBotDetail(id));
    const ownMemories = [...unwrap(this.engine.listBotSharedMemories(id, 200))];
    const projectMemories = this.projectMemories();
    const description = this.storedDescription(id);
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
      const bio = String(input.bio);
      if (this.descriptionColumn()) {
        if (!this.updateDescription(id, bio)) throw new N1BotError("BOT_NOT_FOUND", "BOT 不存在", 404);
      } else {
        // Baseline schema has no `description` column. Keep the profile text in the existing
        // version document through the canonical engine service instead of inventing a column.
        unwrap(this.engine.updateBotVersion(id, { expectedText: bio }, actorId, {
          actorKind: attribution?.actorKind ?? "human",
          attribution: attribution?.attribution,
        }));
      }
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
