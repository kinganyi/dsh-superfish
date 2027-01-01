/**
 * Sample 2 front-end structural types — aligned with SAMPLE-2 API Contract v1.
 *
 * Kept local to the client layer: pure local interfaces only (no host/storage imports).
 */

export type BotRuntimeStatus = "idle" | "running" | "standby" | "external_bridge";

export type RuntimeSourceKind = "inherited" | "explicit" | "peer_default";

export interface BotRuntimeRow {
  readonly botId: string;
  readonly name: string;
  readonly helmetColor?: string;
  readonly sessionUid: string;
  readonly deviceLabel: string;
  readonly agentLabel: string;
  readonly modelLabel: string;
  readonly status: BotRuntimeStatus;
  readonly currentTaskText: string;
  readonly runtimeSource: RuntimeSourceKind;
  readonly runtimeSourceLabel: string;
  readonly locationHint: string;
}

export interface RuntimeAgentOption {
  readonly agentId: string;
  readonly agentLabel: string;
  readonly models: readonly string[];
  readonly defaultModel: string;
}

export interface RuntimeOption {
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly agents: readonly RuntimeAgentOption[];
}

export interface ContextCardData {
  readonly projectKey: string;
  readonly projectName: string;
  readonly streamId: string;
  readonly streamName: string;
  readonly bot: BotRuntimeRow;
  readonly peers: readonly BotRuntimeRow[];
  /** Optional flat alias of the same non-PM partners returned by the real context-card API. */
  readonly bots?: readonly BotRuntimeRow[];
  readonly availableTargets?: readonly RuntimeOption[];
  /** Real workline choices returned by the context-card API (`availableStreams`). */
  readonly availableStreams?: readonly { readonly streamId: string; readonly streamName: string }[];
  readonly sessionTitle?: string;
  readonly sessionRole?: string;
}

export interface RuntimeSelection {
  readonly deviceId: string;
  readonly agentId: string;
  readonly model?: string;
}

export type QuickCreateStepState = "pending" | "running" | "done" | "failed";

export interface QuickCreateStep {
  readonly key: string;
  readonly label: string;
  readonly state: QuickCreateStepState;
}

export interface QuickCreateSagaResult {
  readonly clientRequestId: string;
  readonly status: "running" | "succeeded" | "failed";
  readonly steps: readonly QuickCreateStep[];
  readonly bot?: BotRuntimeRow;
  readonly error?: string;
}

export type ForwardKind = "to_peer" | "to_session" | "cross_tool";

export interface ForwardRequest {
  readonly kind: ForwardKind;
  readonly targetBotId?: string;
  readonly targetSessionUid?: string;
  readonly text: string;
  readonly note?: string;
  readonly sourceLabel: string;
  readonly sourceSessionUid?: string;
  readonly immediateSend?: boolean;
  readonly requestId: string;
}

export type ForwardMode = "sent_to_peer" | "placed_in_draft" | "sent_to_session" | "copy_card";

export interface ForwardResult {
  readonly forwardId: string;
  readonly requestId: string;
  readonly mode: ForwardMode;
  readonly draftText?: string;
  readonly targetSessionUid?: string;
  readonly openSessionUrl?: string;
  readonly copyMarkdown?: string;
  readonly deduplicated: boolean;
  readonly receiptMessage: string;
}

export interface ForwardDialogPeer {
  readonly botId: string;
  readonly name: string;
  readonly sessionUid?: string;
  readonly deviceLabel?: string;
}

export interface SteeringMessage {
  readonly id: string;
  readonly author: string;
  readonly text: string;
  readonly createdAt?: string;
  readonly sourceSessionUid?: string;
  readonly sourceLabel?: string;
  readonly kind?: "discussion" | "todo";
}

export interface SteeringTodo {
  readonly id?: string;
  readonly title?: string;
  readonly text?: string;
  readonly assignee?: string;
  readonly done?: boolean;
}

export interface SteeringMemberRow {
  readonly botId?: string;
  readonly name: string;
  readonly deviceLabel?: string;
  readonly agentLabel?: string;
  readonly status?: string;
}

export interface SteeringPanelData {
  readonly unreadCount: number;
  readonly todoCount: number;
  readonly memberCount: number;
  readonly hopBlocked: boolean;
  readonly messages: readonly SteeringMessage[];
  readonly todos: readonly SteeringTodo[];
  readonly members?: readonly SteeringMemberRow[];
}

export interface ContextAssignStreamResult {
  readonly streamId: string;
  readonly streamName: string;
  readonly sessionTitleUnchanged?: boolean;
}

export interface RuntimePreviewBatchResult {
  readonly diffSummary: string;
  readonly affectedCount: number;
  readonly runningUnaffectedCount: number;
  readonly nextSourceLabel: string;
}

export interface RuntimeApplyBatchResult {
  readonly updated: readonly BotRuntimeRow[];
  readonly diffSummary: string;
}
