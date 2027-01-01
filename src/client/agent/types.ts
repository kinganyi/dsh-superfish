/**
 * Local view-model types for Sample 3 One Self Home (`src/client/agent/`).
 * Aligned with `SAMPLE-3-API-CONTRACT.md` (prefix `/superfish/api/v3`).
 * Pure types and constants only — zero host/storage/domain runtime imports.
 */

export const DEFAULT_API_BASE = "/superfish/api/v3";
export const DEFAULT_HOME_GREETING = "我是超级肥鱼。今天想先看成果，还是跟我聊聊？";

export type PortraitPose = "full" | "chibi" | "bust";
export type PortraitMood = "calm" | "thinking" | "happy" | "alert" | "proud";
export type PortraitPalette = "ocean" | "coral" | "moonlight";

export interface HomeBodyItem {
  readonly key: string;
  readonly label: string;
  readonly statusText: string;
  readonly online: boolean;
}

export interface InboxCounts {
  readonly artifact: number;
  readonly grant: number;
  readonly memory: number;
  readonly question: number;
}

export type InboxKind = keyof InboxCounts;
export type InboxFilter = "all" | InboxKind;

export interface PinnedProject {
  readonly projectKey: string;
  readonly title: string;
  readonly pendingCount: number;
  readonly latestArtifactName: string;
  readonly krHint?: string;
  readonly krId?: string;
}

export interface HomeOverview {
  readonly personaVersion: string;
  readonly onlineLabel: string;
  readonly capabilitySummary: { readonly mounted: number; readonly needConfirm: number };
  readonly bodies: readonly HomeBodyItem[];
  readonly greeting: string;
  readonly inboxCounts: InboxCounts;
  readonly pinnedProjects: readonly PinnedProject[];
  readonly allProjects?: readonly PinnedProject[];
  readonly portraitAssetMap: Record<string, string>;
  readonly portableEnabled?: boolean;
  readonly pendingProposal?: HabitProposalPayload | null;
}

export interface InboxGrantDetail {
  readonly actionHumanText: string;
  readonly reasonText: string;
  readonly impactText: string;
  readonly targetName?: string;
  readonly targetDesc?: string;
}

export interface InboxItem {
  readonly id: string;
  readonly kind: InboxKind;
  readonly title: string;
  readonly summaryText: string;
  readonly sourceLabel: string;
  readonly projectKey?: string;
  readonly krHint?: string;
  readonly grantDetail?: InboxGrantDetail;
}

export type InboxDecisionAction = "allow_once" | "allow_session" | "deny";

export interface InboxDecideResult {
  readonly decided?: boolean;
  readonly removedId?: string;
  readonly counts?: InboxCounts;
  readonly feedbackText?: string;
}

export interface HomeChatAttachment {
  readonly name: string;
  readonly mime: string;
  readonly sizeText: string;
}

export interface InlineGrantCardPayload {
  readonly cardId?: string;
  readonly id?: string;
  readonly requestId?: string;
  readonly ticketId?: string;
  readonly title?: string;
  readonly displayNameZh?: string;
  readonly actionHumanText?: string;
  readonly summaryText?: string;
  readonly argsSummary?: string;
  readonly reasonText?: string;
  readonly status?: string;
}

export interface HomeChatMessagePayload {
  readonly id?: string;
  readonly messageId?: string;
  readonly role?: string;
  readonly text?: string;
  readonly content?: string;
  readonly kind?: string;
  readonly turnId?: string;
  readonly demoModeLabel?: string;
  readonly inlineGrantCard?: InlineGrantCardPayload | null;
  readonly attachments?: readonly HomeChatAttachment[];
}

export interface HabitProposalPayload {
  readonly proposalId: string;
  readonly kind?: string;
  readonly habitText: string;
  readonly evidenceQuote: string;
  readonly status: "proposed" | "active" | "adopted" | "rejected" | string;
  readonly createdAt?: string;
}

export interface HomeChatResponsePayload {
  readonly turnId?: string;
  readonly reply?: string;
  readonly answer?: string;
  readonly replyText?: string;
  readonly messages?: readonly HomeChatMessagePayload[];
  readonly turns?: ReadonlyArray<{ readonly turnId?: string; readonly demoModeLabel?: string }>;
  readonly demoModeLabel?: string;
  readonly inlineGrantCard?: InlineGrantCardPayload | null;
  readonly proposal?: HabitProposalPayload | null;
  readonly habitProposal?: HabitProposalPayload | null;
  readonly tempSessionCount?: number;
}

export interface PortableSourceRef {
  readonly sourceLabel?: string;
  readonly label?: string;
  readonly jumpUrl?: string;
  readonly url?: string;
  readonly sessionId?: string;
}

export interface PortableMessageItem {
  readonly id: string;
  readonly role: "user" | "assistant" | "system" | string;
  readonly text: string;
  readonly createdAt?: string;
  readonly source?: PortableSourceRef | null;
  readonly sourceLink?: PortableSourceRef | string | null;
}

export interface CompanionSettingsState {
  readonly keepMainChatClean: boolean;
  readonly recordToMemory: boolean;
}

export const DEFAULT_COMPANION_SETTINGS: CompanionSettingsState = Object.freeze({
  keepMainChatClean: true,
  recordToMemory: true,
});

export const DEFAULT_BODIES: readonly HomeBodyItem[] = Object.freeze([
  { key: "home", label: "主页长驻会话", statusText: "在线", online: true },
  { key: "orb", label: "随身球/浮窗", statusText: "在线", online: true },
  { key: "side_tab", label: "右栏「她」Tab", statusText: "在线", online: true },
  { key: "external", label: "外部桌宠桥", statusText: "未开启", online: false },
]);

export const DEFAULT_PINNED_PROJECTS: readonly PinnedProject[] = Object.freeze([
  { projectKey: "yanwen", title: "言纹 · 漫剧", pendingCount: 2, latestArtifactName: "第3集海报文案.md" },
  { projectKey: "superfish", title: "SuperFish 插件研发", pendingCount: 1, latestArtifactName: "样板验收报告.md" },
  { projectKey: "zhuangxiu", title: "家庭装修", pendingCount: 0, latestArtifactName: "报价对比表.xlsx" },
]);

export const DEFAULT_INBOX_COUNTS: InboxCounts = Object.freeze({
  artifact: 0,
  grant: 0,
  memory: 0,
  question: 0,
});
