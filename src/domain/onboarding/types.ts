/**
 * Sample 3 onboarding domain types (pure data, no runtime dependencies).
 */

export interface OnboardingBubble {
  readonly clusterId: string;
  readonly label: string;
  readonly conversationCount: number;
  readonly folderCount: number;
  readonly sampleSessionTitles: readonly string[];
}

export interface OnboardingSessionSummary {
  readonly sessionId: string;
  readonly title: string;
  readonly folder: string;
  readonly keywords: readonly string[];
  readonly excerpt: string;
}

export interface OnboardingScanSnapshot {
  readonly scannedMainCount: number;
  readonly totalMainCount: number;
  readonly skippedSubagentCount: number;
  readonly skippedLoopCount: number;
  readonly redactedCount: number;
  readonly bubbles: readonly OnboardingBubble[];
  readonly sessions: readonly OnboardingSessionSummary[];
}

export interface OnboardingDraftWorkline {
  readonly id: string;
  readonly name: string;
}

export interface OnboardingDraftBot {
  readonly botId?: string;
  readonly name: string;
  readonly existing: boolean;
  readonly selected: boolean;
}

export interface OnboardingDraftSession {
  readonly sessionId: string;
  readonly title: string;
  readonly selected: boolean;
}

export interface OnboardingDraft {
  readonly draftId: string;
  readonly name: string;
  readonly goalText: string;
  readonly selected: boolean;
  readonly worklines: readonly OnboardingDraftWorkline[];
  readonly recommendedBots: readonly OnboardingDraftBot[];
  readonly sessions: readonly OnboardingDraftSession[];
  readonly overlapHint?: string;
  readonly mergedFrom?: readonly string[];
}

export interface IngestNotePreview {
  readonly id: string;
  readonly title: string;
  readonly sourceFile: string;
  readonly sourceExcerpt: string;
  readonly tags: readonly string[];
  readonly folder: string;
  readonly selected: boolean;
  readonly content?: string;
}

export interface IngestMemoryPreview {
  readonly id: string;
  readonly text: string;
  readonly scopeLabel: string;
  readonly selected: boolean;
}

export interface IngestPrivacyReport {
  readonly redactedCount: number;
  readonly secretFilesRedacted: number;
  readonly filteredSubagentCount: number;
  readonly injectionAttemptBlocked: boolean;
  readonly blacklistSkippedCount: number;
  readonly statement?: string;
}
