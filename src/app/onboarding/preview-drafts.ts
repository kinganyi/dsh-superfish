/** Preview-only examples, never applied to local sessions. */
import { buildOnboardingBubbles, classifyOnboardingSession } from "../../domain/onboarding/cluster.ts";
import type { OnboardingDraft, OnboardingSessionSummary } from "../../domain/onboarding/types.ts";

interface TemplateDef {
  readonly suffix: string;
  readonly label: string;
  readonly goalText: string;
  readonly worklines: readonly string[];
  readonly bots: readonly { name: string; existing: boolean; botId?: string }[];
  readonly overlapHint?: string;
}

const TEMPLATES: readonly TemplateDef[] = [
  {
    suffix: "yanwen",
    label: "漫剧《言纹》",
    goalText: "做出一部让观众追下去的东方奇幻短剧，完成第 3 集全流程交付",
    worklines: ["剧本与台词", "画面与镜头", "声音与混音"],
    bots: [
      { name: "编剧阿纸", existing: true, botId: "bot-bianju-azhi" },
      { name: "海报设计师阿蓝", existing: true, botId: "bot-haibao-alan" },
      { name: "混音师小满", existing: false },
    ],
  },
  {
    suffix: "superfish",
    label: "SuperFish 插件研发",
    goalText: "把 SuperFish 3.0 插件做成每天都能用的桌面副驾",
    worklines: ["核心引擎", "路由与接口", "前端体验"],
    bots: [
      { name: "引擎工程师阿深", existing: true, botId: "bot-engine-ashen" },
      { name: "体验设计师阿晴", existing: false },
    ],
    overlapHint: "与现有项目『SuperFish自进化』重合度 78%，建议并入现有项目而非新建",
  },
  {
    suffix: "renovation",
    label: "家庭装修",
    goalText: "把新家的装修预算、设计与施工安排清楚",
    worklines: ["预算与采购", "设计方案", "施工跟进"],
    bots: [{ name: "装修管家阿筑", existing: false }],
  },
  {
    suffix: "codex",
    label: "Codex 外部协作",
    goalText: "把 Codex 外部协作的调研与实验结论沉淀下来",
    worklines: ["调研", "实验", "接口对接"],
    bots: [{ name: "调研助手阿查", existing: true, botId: "bot-diaoyan-acha" }],
  },
];

function templateFor(label: string): TemplateDef | undefined {
  return TEMPLATES.find((t) => t.label === label);
}

export function buildDraftsFromSessions(sessions: readonly OnboardingSessionSummary[], runId = "run"): OnboardingDraft[] {
  const bubbles = buildOnboardingBubbles(sessions);
  const drafts: OnboardingDraft[] = [];
  for (const bubble of bubbles) {
    const tpl = templateFor(bubble.label);
    if (!tpl) continue;
    const members = sessions.filter((s) => classifyOnboardingSession(s).label === bubble.label);
    const draftId = `draft_${runId}_${tpl.suffix}`;
    drafts.push({
      draftId,
      name: tpl.label,
      goalText: tpl.goalText,
      selected: true,
      worklines: tpl.worklines.map((name, i) => ({ id: `${draftId}_wl_${i + 1}`, name })),
      recommendedBots: tpl.bots.map((b) => ({ ...(b.botId ? { botId: b.botId } : {}), name: b.name, existing: b.existing, selected: true })),
      sessions: members.slice(0, 12).map((s) => ({ sessionId: s.sessionId, title: s.title, selected: true })),
      ...(tpl.overlapHint ? { overlapHint: tpl.overlapHint } : {}),
    });
  }
  return drafts;
}

export function createPreviewDrafts(sessions: OnboardingSessionSummary[], input: { runId: string }) {
    const drafts = buildDraftsFromSessions(sessions, input.runId.replace(/[^A-Za-z0-9]/g, "").slice(-10));
    if (drafts.length < 4) {
      // Fall back to the four canonical cards when the scan has no session set yet.
      const labels = ["漫剧《言纹》", "SuperFish 插件研发", "家庭装修", "Codex 外部协作"];
      const have = new Set(drafts.map((d) => d.name));
      for (const label of labels) {
        if (have.has(label)) continue;
        const tpl = templateFor(label)!;
        const draftId = `draft_${input.runId.replace(/[^A-Za-z0-9]/g, "").slice(-10)}_${tpl.suffix}`;
        drafts.push({
          draftId, name: tpl.label, goalText: tpl.goalText, selected: true,
          worklines: tpl.worklines.map((name, i) => ({ id: `${draftId}_wl_${i + 1}`, name })),
          recommendedBots: tpl.bots.map((b) => ({ ...(b.botId ? { botId: b.botId } : {}), name: b.name, existing: b.existing, selected: true })),
          sessions: [],
          ...(tpl.overlapHint ? { overlapHint: tpl.overlapHint } : {}),
        });
      }
    }
    return drafts;
}
