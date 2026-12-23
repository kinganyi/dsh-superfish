/** Owner-initiated local intents. Pure suggestions only. Confirmation is handled by the owner route. */
import type { CompanionMessage, CompanionProposal, CompanionReply, CompanionSource } from "../domain/companion.ts";
import { asksAboutSystem, contentSignature, excerpt, formatLocalDateTime, gatherEvidence, recordSource, relevance } from "./companion-evidence.ts";
import type { CompanionInquiry } from "./companion-inquiry.ts";

function hourNumber(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  let hour = 0;
  for (const ch of s.replace("两", "二")) {
    if (ch === "十") hour = (hour || 1) * 10;
    else hour += "零一二三四五六七八九".indexOf(ch);
  }
  return hour;
}

/** Never infer a zone or a trigger time from a vague expression. Host local time matches DSH. */
function parseDueAt(text: string, now = new Date()): string | undefined {
  const offset = /(?:^|[^\d.])(\d{1,4})\s*(分钟|小时|天)后/.exec(text);
  if (offset && +offset[1] > 0) {
    const minutes = { 分钟: 1, 小时: 60, 天: 1440 }[offset[2]]!;
    return new Date(now.getTime() + +offset[1] * minutes * 60_000).toISOString();
  }
  const day = /今天|明天|后天|(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?/.exec(text);
  if (!day) return;
  const d = new Date(now);
  if (day[1]) {
    d.setFullYear(+day[1], +day[2] - 1, +day[3]);
    if (d.getFullYear() !== +day[1] || d.getMonth() + 1 !== +day[2] || d.getDate() !== +day[3]) return;
  } else {
    d.setDate(d.getDate() + ["今天", "明天", "后天"].indexOf(day[0]));
  }
  const rest = text.slice(day.index + day[0].length);
  const clock = /^\s*(上午|早上|中午|下午|晚上)?\s*(\d{1,2}|[一二]?十[一二三四五六七八九]?|[零一二两三四五六七八九])(?:[:：](\d{2})|点(半|\d{1,2}分?)?)(?!\d)/.exec(rest);
  if (!clock) return;
  let h = hourNumber(clock[2]);
  const m = clock[4] === "半" ? 30 : Number(clock[3] ?? clock[4]?.replace("分", "") ?? "0");
  if (clock[1] && h > 12) return;
  if (["中午", "下午", "晚上"].includes(clock[1]) && h < 12) h += 12;
  if (h > 23 || m > 59) return;
  d.setHours(h, m, 0, 0);
  return d > now && d.getHours() === h ? d.toISOString() : undefined;
}

export function localProposal(text: string): CompanionProposal | null {
  const request = text.trim().replace(/^(?:请你?|帮我|麻烦你?|替我|给我|\s)+/, "");
  const quiet = /^(开启|打开|启用|关闭|取消|停用)(?:全局|系统)?(?:免打扰|勿扰|静默)(?:模式)?[。！!\s]*$/.exec(request);
  if (quiet) {
    const enabled = /开启|打开|启用/.test(quiet[1]);
    return {kind:"quiet", quiet:enabled, text:(enabled?"开启":"关闭")+" SuperFish 全局免打扰"};
  }
  const theme = /^(?:把|将)?(?:界面|系统|SuperFish|主题|的|\s)*(?:切换|切|换|调整|调|改|设置|设|使用|开启|打开|恢复)(?:至|为|到|成)?\s*(深色|暗色|夜间|浅色|亮色|白天|自动|跟随(?:宿主|系统|DSH))(?:模式|主题)?[。！!\s]*$/i.exec(request);
  if (theme) {
    const mode = /深色|暗色|夜间/.test(theme[1]) ? "dark" : /浅色|亮色|白天/.test(theme[1]) ? "light" : "auto";
    return { kind: "theme", theme: mode, text: "切换主题为" + { dark: "深色", light: "浅色", auto: "跟随 DSH" }[mode] };
  }
  const note = /^(?!记下(?:约定|待办))(记住|记下|记一下|保存为(?:长期)?记忆|记录反思|反思笔记|自我观察|记为反思)[：:，,\s]*([\s\S]+)$/.exec(request);
  if (note && note[2].trim() && note[2].trim().length <= 4000) {
    return { kind: /反思|观察/.test(note[1]) ? "reflection" : "memory", text: note[2].trim() };
  }
  const commitment = /^((?:今天|明天|后天|\d{4}[-/年]|\d+\s*(?:分钟|小时|天)后).{0,21}?)?(?:提醒我|约定|记个约定|记下约定|添加约定|立个约定|记个待办|记下待办|添加待办|新建待办|加个待办)[：:，,\s]*([\s\S]+)$/.exec(request);
  if (commitment) {
    const task = ((commitment[1] ?? "") + commitment[2]).trim();
    if (!task || task.length > 4000) return null;
    const dueAt = parseDueAt(task);
    return { kind: "commitment", text: task, ...(dueAt ? { dueAt } : {}) };
  }
  return null;
}

export function pending(proposal: CompanionProposal): CompanionReply {
  const intro = {
    memory: "确认保存为长期记忆？",
    reflection: "确认保存这条反思？",
    commitment: "确认加入待办？",
    quiet: proposal.kind === "quiet" ? `确认${proposal.quiet ? "开启" : "关闭"}免打扰？` : "确认免打扰设置？",
    theme: "确认切换主题？",
  };
  return { model: null, text: intro[proposal.kind], proposal, sources: [] };
}

/**
 * Model changes never start a new identity. Recheck prior citations at read time.
 * This is the source-validity half only: whether a turn may carry sources at all is decided
 * by the caller (`input.allowContext` for ordinary turns, the explicit per-thread opt-in for
 * local-only turns). A revocation or completion must invalidate the citation in every case.
 */
function stillVisible(input: CompanionInquiry, source: CompanionSource): boolean {
  if (source.kind === "record") {
    const r = input.currentRecord(source.id);
    if (!r || r.done === true) return false;
    return source.signature ? r.signature === source.signature : (r.excerpt === source.excerpt && r.title === source.title);
  }
  if (source.kind === "vault_doc") {
    const doc = input.engine.getVaultDocDetail(source.id);
    if (!doc.ok || !doc.data.aiVisible || doc.data.presence !== "present") return false;
    return !source.signature || source.signature === contentSignature(doc.data.title, doc.data.body);
  }
  if (source.kind === "memory") {
    const entry = input.engine.getMemoryDetail(source.id);
    if (!entry.ok || !entry.data.aiVisible || entry.data.status !== "active" || entry.data.visibility !== "shared") return false;
    return !source.signature || source.signature === contentSignature(entry.data.title, entry.data.body);
  }
  return ["identity","project","overview","health","evolution","bot"].includes(source.kind);
}

// Explicit owner lookups are local queries, not model requests. They must keep working
// while the "let the model look things up" privacy switch is off (SUPERFISH-NEXT: 本人本地查询不受模型查阅开关限制).
// Only explicit, whole-sentence lookup commands. Ordinary writing/analysis requests whose
// topic merely mentions projects, system status or shared memories must keep going to the model.
const OWNER_LOCAL_LOOKUP_INTENTS: readonly RegExp[] = [
  /^(?:请|帮我|麻烦|请问)?\s*(?:查看|查一下|查一查|查询|看看|看一下|检查|检查一下|显示|列出|告诉我)?\s*(?:一下)?\s*(?:我的|我们的)?(?:项目进展|项目进度)(?:和(?:各条)?工作线(?:的)?(?:阻塞|进展|进度|状态|情况))?(?:情况|如何|怎么样|怎样|是什么|有哪些|吗|呢)?[？?。！!\s]*$/,
  /^(?:请|帮我|麻烦|请问)?\s*(?:查看|查一下|查一查|查询|看看|看一下|检查|检查一下|显示|列出|告诉我)?\s*(?:一下)?\s*(?:现在|当前|目前)?(?:的)?(?:系统状态|运行状态|系统健康|健康状态)(?:如何|怎么样|怎样|情况|吗|呢)?[？?。！!\s]*$/,
  /^(?:请|帮我|麻烦|请问)?\s*(?:查看|查一下|查一查|查询|看看|看一下|检查|显示|列出|告诉我)?\s*(?:一下)?\s*(?:最近的?|当前的?|现在的?)?进化(?:分析|回顾|进展|指标|情况)(?:有?什么进展|有哪些|怎么样|如何|如何了|情况|待确认)?[？?。！!\s]*$/,
  /^(?:请|帮我|麻烦|请问)?\s*(?:查看|查一下|查一查|查询|看看|看一下|检查|显示|列出|告诉我|还有哪些|还有)?\s*(?:一下)?\s*(?:我的|当前|现在|最近的?)?(?:(?:未履约|未完成|未完|到期)?的?约定(?:有哪些|未履约|未完成|到期|待履行)?|(?:未完成|未履约)?的?待办(?:有哪些|未完成|未履约|到期|待履行)?)(?:的)?(?:有哪些|未完成|未履约|到期|待履行|吗|呢)?[？?。！!\s]*$/,
  /^(?:请|帮我|麻烦|请问)?\s*(?:查看|查一下|查一查|查询|看看|看一下|显示|列出|告诉我)?\s*(?:一下)?\s*(?:我的|我们的)?(?:共同记忆|共同记录|长期记忆|长期记录)(?:有哪些|有什么|是什么|内容|记录)?[？?。！!\s]*$/,
];

export function ownerLocalLookup(text: string): boolean {
  const q = typeof text === "string" ? text.trim() : "";
  return q.length > 0 && OWNER_LOCAL_LOOKUP_INTENTS.some((pattern) => pattern.test(q));
}

/** Owner queries run locally. Provider prompts require an explicit, per-thread local-history choice. */
export function conversationWindow(history: readonly CompanionMessage[], input?: CompanionInquiry): CompanionMessage[] {
  const pairs: Array<[CompanionMessage, CompanionMessage]> = [];
  for (let i = 0; i < history.length - 1; i += 1) {
    const user = history[i]!;
    const answer = history[i + 1]!;
    if (user.role !== "user" || answer.role !== "assistant" || user.threadId !== answer.threadId) continue;
    i += 1;
    if (answer.sources?.some(s => s.kind === "origin")) continue;
    if (!input) { pairs.push([user, answer]); continue; }
    // `model === null` covers local answers persisted before `localOnly` was recorded, so an
    // upgraded database cannot replay old local lookups into a provider prompt either.
    const localOnly = answer.localOnly === true || answer.model == null;
    if (localOnly && !input.includeLocalHistory) continue;
    // Pending commands were processed locally. A separate confirmed record may be recalled.
    if (!answer.model && answer.proposal) continue;
    // The owner explicitly ticked "carry earlier local-only Q&A into this conversation":
    // that opt-in carries those local answers even when the general record lookup switch is
    // off, but it never skips revalidating what they cited. Revoked, edited, completed or
    // re-scoped sources invalidate the old answer exactly as they do for model answers.
    const localOptIn = localOnly && input.includeLocalHistory === true;
    if (answer.sources?.length) {
      if (!localOptIn && !input.allowContext) continue;
      if (!answer.sources.every(s => stillVisible(input, s))) continue;
    }
    pairs.push([user, answer]);
  }
  // "最近 7 轮可用问答": select the last seven usable Q&A rounds, not seven raw pairs that
  // shrink further when some rounds are filtered out for visibility/local-only reasons.
  const recent = pairs.slice(-7).flat();
  return input ? recent : recent.filter(m => m.role === "user");
}

function localEvidence(input: CompanionInquiry): { intro: string; sources: CompanionSource[] } {
  const { text, history, identity, engine, origin } = input;
  if (origin) {
    return {
      intro: "当前为离线模式，无法调用模型解读这份资料。",
      sources: [{ kind: "origin", id: origin.id, title: "背景资料", excerpt: "仅本轮引用" }],
    };
  }
  if (/你是谁|你的身份|你什么时候诞生|你是哪天/.test(text)) {
    return {
      intro: `我是 SuperFish 主页助手，创建于 ${formatLocalDateTime(identity.createdAt)}。切换模型不影响历史记录。`,
      sources: [{ kind: "identity", id: identity.id, title: "身份记录", excerpt: formatLocalDateTime(identity.createdAt) }],
    };
  }
  if (/历史对话|聊天记录|上(?:次|一条|一句)|聊过|刚才|刚刚|之前说/.test(text)) {
    const keyword = text.split(/[:：]/)[1]?.trim() ?? "";
    const sources = conversationWindow(history).filter(m => m.role === "user" && m.text.includes(keyword))
      .reverse().slice(0, 4).map(m => ({ kind: "history", id: m.id, title: "你在本次对话中说过", excerpt: excerpt(m.text) }));
    return { intro: sources.length ? "本次对话中的相关提问" : "未找到相关记录。", sources };
  }
  const kind = /约定|承诺|提醒|履约|答应|待办/.test(text) ? "commitment"
    : /反思|自我观察|反思笔记/.test(text) ? "reflection"
    : /共同记忆|长期记忆|请你记住|记得|我的偏好/.test(text) ? "memory"
    : /前史|来历|诞生前|背景资料/.test(text) ? "origin" : null;
  const records = input.localRecords?.() ?? input.records;
  const excerptScore = relevance(text);
  const related = records.filter(r => r.kind !== "origin" && excerptScore(r.text) > 0);
  if (kind || (related.length && !asksAboutSystem(text))) {
    const matches = kind ? records.filter(r => r.kind === kind) : related;
    const wantDone = /已完成|已兑现|已履约|已办/.test(text);
    const openOnly = /待办|还欠|未完成|未履约|还有/.test(text);
    const filtered = matches.filter(r => r.kind !== "commitment" || (wantDone ? r.done : !openOnly || !r.done));
    const sources = [...filtered].sort((a, b) => Number(a.done) - Number(b.done) ||
      excerptScore(b.text) - excerptScore(a.text)).slice(0, 6).map(recordSource);
    return { intro: sources.length ? "这次找到了这些记录" : "未找到相关记录。", sources };
  }
  if (!/^(你好|在吗|帮助|怎么用|你能做什么|我能做什么|hi|hello)[？?！!。]*$/i.test(text)) {
    const sources = gatherEvidence(engine, text);
    if (sources.length) return { intro: "本地查询结果", sources };
  }
  return { intro: "可以试试「查看项目进展」「检查系统状态」「查一下知识库里的发布流程」「请记住……」「明天上午九点提醒我……」「查看我的待办」「开启免打扰」或「切到深色模式」。", sources: [] };
}

export function localAnswer(input: CompanionInquiry, notice: string): CompanionReply {
  const { intro, sources } = localEvidence(input);
  return {
    text: [intro, ...sources.map(s => s.title + "　" + s.excerpt)].join("\n\n"),
    model: null, notice, sources,
    // Local answers may quote owner-private records (ownerRecall). They are never eligible
    // for a provider prompt unless the owner explicitly opts this thread into local history.
    localOnly: true,
  };
}
