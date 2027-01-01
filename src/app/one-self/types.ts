/**
 * One Self home page DTO types (SAMPLE-3 API contract v1, /superfish/api/v3/home/*).
 */

export type InboxKind = "artifact" | "grant" | "memory" | "question";

export interface InboxCounts {
  readonly artifact: number;
  readonly grant: number;
  readonly memory: number;
  readonly question: number;
}

export interface InboxGrantOption {
  readonly action: "allow_once" | "allow_session" | "deny";
  readonly label: string;
}

export interface InboxGrantDetail {
  readonly actionHumanText: string;
  readonly reasonText: string;
  readonly impactText: string;
  readonly targetName: string;
  readonly targetDesc: string;
  readonly options: readonly InboxGrantOption[];
}

export interface InboxItem {
  readonly id: string;
  readonly kind: InboxKind;
  readonly title: string;
  readonly summaryText: string;
  readonly sourceLabel: string;
  readonly grantDetail?: InboxGrantDetail;
}

export interface InboxView {
  readonly items: InboxItem[];
  readonly counts: InboxCounts;
}

export interface HomeBody {
  readonly key: string;
  readonly label: string;
  readonly statusText: string;
  readonly online: boolean;
}

export interface PinnedProject {
  readonly projectKey: string;
  readonly title: string;
  readonly pendingCount: number;
  readonly latestArtifactName: string;
}

export interface HomeOverview {
  readonly personaVersion: string;
  readonly onlineLabel: string;
  readonly capabilitySummary: { readonly mounted: number; readonly needConfirm: number };
  readonly bodies: readonly HomeBody[];
  readonly greeting: string;
  readonly inboxCounts: InboxCounts;
  readonly pinnedProjects: readonly PinnedProject[];
  readonly portraitAssetMap: Readonly<Record<string, string>>;
}

export interface InlineGrantCardView {
  readonly receiptId?: string | null;
  readonly cardId: string;
  readonly turnId: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly title: string;
  readonly actionHumanText: string;
  readonly reasonText: string;
  readonly impactText: string;
  readonly targetName: string;
  readonly targetDesc: string;
  readonly options: readonly InboxGrantOption[];
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

export interface ChatMessageView {
  readonly messageId: string;
  readonly turnId: string | null;
  readonly role: string;
  readonly text: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly inlineGrantCard?: InlineGrantCardView;
}

export interface ChatTurnView {
  readonly state?: string;
  readonly turnId: string;
  readonly userText: string;
  readonly createdAt: string;
  readonly cardId: string | null;
  readonly proposalId: string | null;
  readonly demoModeLabel: string;
}

export interface HomeChatView {
  readonly state?: string;
  readonly growthError?: string;
  readonly proposal?: ProposalView;
  readonly turnId: string | null;
  readonly messages: ChatMessageView[];
  readonly turns: ChatTurnView[];
  readonly inlineGrantCard?: InlineGrantCardView;
  readonly demoModeLabel: string;
  readonly proposalId?: string;
}

export interface ProposalView {
  readonly proposalId: string;
  readonly kind: string;
  readonly habitText: string;
  readonly evidenceQuote: string;
  readonly status: string;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly editedText: string | null;
}

export interface BubbleSettings {
  readonly keepMainChatClean: boolean;
  readonly recordToMemory: boolean;
}

export interface PortableSourceLink {
  readonly label: string;
  readonly jumpUrl: string;
}

export interface PortableMessageView {
  readonly messageId: string;
  readonly role: string;
  readonly text: string;
  readonly createdAt: string;
  readonly mergedToMain: boolean;
  readonly sourceLink?: PortableSourceLink;
}

export interface OwnerAttribution {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

/** Injected by the host. An attribution from the request body is not evidence. */
export type HomeOwnerGuard = (owner: OwnerAttribution) => boolean;
