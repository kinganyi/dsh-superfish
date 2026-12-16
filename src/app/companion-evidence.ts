/** Read-only projections for the companion. Never serialize a raw engine result into a prompt. */
import type { CompanionRecord, CompanionSource } from "../domain/companion.ts";
import type { EngineForPanel } from "../domain/engine.ts";
import { makeSnippet, tokenize } from "../domain/search-provenance.ts";
import { sha256Hex } from "../domain/hashing.ts";

type ReadingPort = Pick<EngineForPanel,
  "getOverview" | "getHealth" | "getAnalysisOverview" | "listBotsBrief" |
  "listProjects" | "patrolProject" | "searchFederated" |
  "getMemoryDetail" | "getVaultDocDetail"
>;

export const recordLabels = {
  memory: "共同记忆", commitment: "约定", reflection: "自我观察", origin: "诞生前的资料",
} as const;

export function excerpt(s: string, max = 240): string {
  return makeSnippet(s.replaceAll("\0", ""), max - 1).toWellFormed();
}

/** Prefer exact substrings. Fall back to the same CJK terms as federated search. */
export function relevance(query: string): (body: string) => number {
  const needle = query.toLowerCase().trim();
  const tokens = new Set(tokenize(needle));
  return (body) => {
    if (!needle) return 0;
    if (body.toLowerCase().includes(needle)) return tokens.size + 1;
    const hits = new Set(tokenize(body).filter(t => tokens.has(t)));
    return hits.size;
  };
}

export function recordSource(r: CompanionRecord): CompanionSource {
  const state = r.kind === "commitment"
    ? (r.done ? " · 已履约" : " · 待履约") + (r.dueAt ? " · 到期 " + r.dueAt : "")
    : "";
  return {
    kind: r.kind === "origin" ? "origin" : "record",
    id: r.id,
    title: recordLabels[r.kind] + state,
    excerpt: r.kind === "origin" ? "诞生前资料，非亲历" : excerpt(r.text, 520),
    signature: recordSignature(r),
  };
}

export function recordSignature(r: CompanionRecord): string {
  return "record:" + sha256Hex(JSON.stringify([r.kind, r.text, r.dueAt ?? null, r.done, r.version]));
}

export function contentSignature(title: string, body: string): string {
  return "sha256:" + sha256Hex(title + "\n" + body);
}

export function relevantRecords(records: readonly CompanionRecord[], query: string, max: number): CompanionSource[] {
  const score = relevance(query);
  const personal = /共同|我们|你自己|以前|之前|还记得|偏好|习惯|你是谁|自我观察/.test(query);
  const promises = /约定|承诺|提醒|履约|待办|答应/.test(query);
  return records.filter(r => r.kind !== "origin").map(r => ({
    r, score: score(r.text) + Number(personal || (promises && r.kind === "commitment" && !r.done)),
  })).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, max).map(({ r }) => recordSource(r));
}

const topics = {
  projects: /项目|进度|进展|工作线|阻塞|阻碍|停滞|卡住|待处理|待办|会话|project|progress/i,
  status: /健康|运行|状态|系统|总体|总览|近况|最近|今天|统计|异常|待办|待处理|health|overview/i,
  evolution: /进化|提案|采纳|职能|分析批次|语料|提炼|审批|evolution/i,
  bots: /bot|角色|主脑|旗舰|团队|花名册/i,
};
export function asksAboutSystem(text: string): boolean {
  return Object.values(topics).some(t => t.test(text));
}

function projectSources(engine: ReadingPort, question: string): CompanionSource[] {
  const res = engine.listProjects();
  if (!res.ok) return [];
  const needle = question.toLowerCase();
  const named = res.data.filter(p =>
    needle.includes(p.name.toLowerCase()) || needle.includes(p.key.toLowerCase()));
  const requested = named.length > 0;
  const projects = (requested ? named : [...res.data]).sort((a, b) =>
    Number(b.status === "active") - Number(a.status === "active") ||
    b.openHumanQuestions - a.openHumanQuestions ||
    b.progress.blockedLeaves - a.progress.blockedLeaves ||
    b.updatedAt.localeCompare(a.updatedAt)
  );
  const status = { active: "推进中", archived: "归档", paused: "暂停" };
  return projects.slice(0, 4).map((p, index) => {
    let detail = `${status[p.status]}，进度 ${p.progress.label}，${p.streamCount} 条工作线，` +
      `${p.activeSessionCount} 个活跃会话，${p.progress.blockedLeaves} 项阻塞，${p.openHumanQuestions} 项待你处理`;
    // Drill down into at most one project. Patrol has no side effects. Avoid goals, paths, transcripts and ticket text.
    if (index === 0 && p.streamCount > 0) {
      const report = engine.patrolProject(p.key);
      if (report.ok) {
        const streams = [...report.data.streams].sort((a, b) =>
          b.progress.blockedLeaves - a.progress.blockedLeaves || b.openTickets - a.openTickets);
        detail += streams.slice(0, 3).map(s =>
          `。工作线「${excerpt(s.name, 50)}」${s.progress.label}，${s.sessionCount} 个会话` +
          (s.openTickets > 0 ? `，${s.openTickets} 条待答` : "") +
          (s.progress.blockedLeaves > 0 ? `，${s.progress.blockedLeaves} 项阻塞` : "")
        ).join("");
      }
    }
    return { kind: "project", id: p.projectId, title: excerpt(p.name, 96), excerpt: excerpt(detail, 480) };
  });
}

export function gatherEvidence(engine: ReadingPort, query: string, forceLookup = false): CompanionSource[] {
  const question = query.trim().slice(0, 200);
  if (!question) return [];
  const items: CompanionSource[] = [];
  const status = topics.status.test(question);
  const evolution = topics.evolution.test(question);
  if (topics.projects.test(question) || status) items.push(...projectSources(engine, question));
  if (evolution || status || topics.projects.test(question)) {
    const res = engine.getOverview();
    if (res.ok) {
      const c = res.data.counts;
      items.push({ kind: "overview", id: "overview", title: "系统总览",
        excerpt: `${c.projects} 个项目，${c.streams} 条工作线，${c.activeSessions} 个活跃会话，` +
          `${c.bots} 个 BOT，${c.functions} 项职能，进化提案 ${c.readyDecisions} 项待确认、${c.brewingDecisions} 项酝酿中` });
    }
  }
  if (status) {
    const health = engine.getHealth();
    if (health.ok) {
      const { control, memory, corpus } = health.data.databases;
      const state = (ok: boolean) => ok ? "正常" : "异常";
      items.push({ kind: "health", id: "health", title: "数据库检查",
        excerpt: `控制库${state(control.ok)}，记忆库${state(memory.ok)}，语料库${state(corpus.ok)}` });
    }
  }
  if (evolution) {
    // getEvolutionInbox also settles pending judgements. Do not trigger that from an inquiry.
    const res = engine.getAnalysisOverview();
    if (res.ok) {
      const a = res.data;
      items.push({ kind: "evolution", id: "analysis", title: "进化分析",
        excerpt: `知识库已分析 ${a.vaultAnalyzedDocs}/${a.vaultTotalDocs} 篇，语料已粗筛 ${a.corpusTriagedSegments} 段，其中高价值 ${a.corpusHighValueSegments} 段` });
    }
  }
  if (topics.bots.test(question)) {
    const bots = engine.listBotsBrief();
    if (bots.ok) {
      const ordered = [...bots.data].sort((a, b) => Number(b.isFlagship) - Number(a.isFlagship));
      for (const bot of ordered.slice(0, 4)) {
        items.push({ kind: "bot", id: bot.botId, title: excerpt(bot.name, 96),
          excerpt: (bot.isFlagship ? "旗舰 BOT" : "BOT") + " · " + bot.status });
      }
    }
  }
  if (forceLookup || !items.length || /查|检索|资料|知识|记忆|文档|经验|依据|原因/.test(question)) {
    const keyword = question.replace(/^(?:请|帮我|麻烦|在|从|到|关于|搜索|查询|查找|查一下|搜一下|搜搜|检索|知识库|记忆库|文档|资料|里|中|有关|的|[：:，\s])+/u, "").trim();
    if (keyword) {
      const res = engine.searchFederated({
        caller: "ai", includeCorpus: false, sharedPreview: true, query: keyword, limit: 3,
      });
      if (res.ok) {
        for (const hit of res.data.hits) {
          if (hit.aiVisible !== true || !hit.authoritative || (hit.source !== "memory" && hit.source !== "vault")) continue;
          if (hit.source === "memory") {
            const detail = engine.getMemoryDetail(hit.id);
            if (!detail.ok || !detail.data.aiVisible || detail.data.status !== "active" || detail.data.visibility !== "shared") continue;
            items.push({ kind: "memory", id: hit.id, title: excerpt(hit.title, 96), excerpt: excerpt(hit.snippet),
              signature: contentSignature(detail.data.title, detail.data.body) });
          } else {
            const detail = engine.getVaultDocDetail(hit.id);
            if (!detail.ok || !detail.data.aiVisible || detail.data.presence !== "present") continue;
            items.push({ kind: "vault_doc", id: hit.id, title: excerpt(hit.title, 96), excerpt: excerpt(hit.snippet),
              signature: contentSignature(detail.data.title, detail.data.body) });
          }
        }
      }
    }
  }
  return items.slice(0, 10);
}
