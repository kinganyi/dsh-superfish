/**
 * Deterministic local-rule clustering for the cold-start A topic bubbles.
 *
 * Pure logic only: no filesystem, no clock, no randomness. The same sessions always
 * produce the same bubble set so the preview and the persisted run agree.
 */
import type { OnboardingBubble, OnboardingSessionSummary } from "./types.ts";

interface TopicRule {
  readonly id: string;
  readonly label: string;
  readonly pattern: RegExp;
}

const TOPIC_RULES: readonly TopicRule[] = [
  { id: "topic-yanwen", label: "漫剧《言纹》", pattern: /言纹|漫剧|分镜|剧本|第\s*3\s*集|海报|配音|剪辑/u },
  { id: "topic-superfish", label: "SuperFish 插件研发", pattern: /superfish|插件|冷启动|路由|引擎|看板/iu },
  { id: "topic-renovation", label: "家庭装修", pattern: /装修|水电|客厅|主材|预算|报价/u },
  { id: "topic-codex", label: "Codex 外部协作", pattern: /codex|调研|实验/iu },
];

export interface OnboardingTopicAssignment {
  readonly clusterId: string;
  readonly label: string;
}

export function classifyOnboardingSession(session: OnboardingSessionSummary): OnboardingTopicAssignment {
  const hay = [
    session.title,
    session.folder,
    session.keywords.join(" "),
    session.excerpt,
  ].join(" ");
  for (const rule of TOPIC_RULES) {
    if (rule.pattern.test(hay)) return { clusterId: rule.id, label: rule.label };
  }
  const folder = session.folder.trim();
  const suffix = folder.length > 0 ? folder.split(/[\\/]/u).filter(Boolean).pop() ?? folder : "";
  return { clusterId: "topic-misc", label: suffix.length > 0 ? suffix : "其他主题" };
}

export function buildOnboardingBubbles(sessions: readonly OnboardingSessionSummary[]): OnboardingBubble[] {
  const groups = new Map<string, {
    label: string;
    titles: string[];
    folders: Set<string>;
  }>();
  for (const session of sessions) {
    const assignment = classifyOnboardingSession(session);
    const key = assignment.clusterId === "topic-misc" ? `topic-misc:${assignment.label}` : assignment.clusterId;
    let group = groups.get(key);
    if (!group) {
      group = { label: assignment.label, titles: [], folders: new Set<string>() };
      groups.set(key, group);
    }
    group.titles.push(session.title);
    if (session.folder.length > 0) group.folders.add(session.folder);
  }
  const bubbles: OnboardingBubble[] = [];
  for (const [key, group] of groups) {
    bubbles.push({
      clusterId: key,
      label: group.label,
      conversationCount: group.titles.length,
      folderCount: group.folders.size,
      sampleSessionTitles: group.titles.slice(0, 5),
    });
  }
  bubbles.sort((a, b) => {
    if (b.conversationCount !== a.conversationCount) return b.conversationCount - a.conversationCount;
    return a.label.localeCompare(b.label, "zh-CN");
  });
  return bubbles;
}

export function keywordTokensForSession(text: string): string[] {
  const candidates = ["言纹", "漫剧", "分镜", "剧本", "海报", "配音", "剪辑", "插件", "路由", "引擎", "冷启动", "看板", "装修", "水电", "客厅", "主材", "预算", "报价", "Codex", "调研", "实验", "周报"];
  const lower = text.toLowerCase();
  const out: string[] = [];
  for (const word of candidates) {
    if (lower.includes(word.toLowerCase())) out.push(word);
  }
  return out.slice(0, 8);
}
